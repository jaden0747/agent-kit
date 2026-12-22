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
import { layoutShortcutRows, previewLines, sanitizeMultilineText } from "../terminal-text.ts";
import { filterBloatCategories, filterBloatItems } from "./analyzer.ts";
import {
  bloatShortcuts,
  formatCategorySummarySegments,
  formatPercent,
  formatTokens,
  nextViewMode,
  renderBar,
  singleLine,
} from "./format.ts";
import type { BloatCategory, BloatItem, BloatReport, BloatViewMode } from "./types.ts";

export interface ContextBloatOverlayOptions {
  report: BloatReport;
  initialMode: BloatViewMode;
  initialQuery?: string;
}

export class ContextBloatOverlay implements Focusable {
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
    options: ContextBloatOverlayOptions,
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
    return maxOverlayRows(this.tui, 0.86);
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
          ? this.filteredCategories.findIndex((category) => category.category === keepKey)
          : this.filteredItems.findIndex((entry) => entry.id === keepKey);
      if (idx >= 0) {
        this.selectedIndex = idx;
        return;
      }
    }

    this.selectedIndex = this.mode === "timeline"
      ? length - 1
      : Math.max(0, Math.min(this.selectedIndex, length - 1));
  }

  private moveSelection(delta: number): void {
    const length = this.activeListLength();
    if (length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(length - 1, this.selectedIndex + delta));
  }

  private listPageStep(): number {
    return Math.max(3, Math.min(10, Math.floor(this.maxOverlayRows() * 0.35)));
  }

  private openDetail(entry: BloatItem): void {
    this.expandedItem = entry;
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

  handleInput(terminalInput: string): void {
    if (matchesKey(terminalInput, "ctrl+c")) {
      this.done();
      return;
    }

    if (this.expandedItem) {
      if (
        this.keybindings.matches(terminalInput, "tui.select.cancel") ||
        this.keybindings.matches(terminalInput, "tui.select.confirm") ||
        matchesKey(terminalInput, "enter") ||
        matchesKey(terminalInput, "escape") ||
        terminalInput === "q"
      ) {
        this.closeDetail();
        return;
      }
      if (
        this.keybindings.matches(terminalInput, "tui.select.up") ||
        matchesKey(terminalInput, "up") ||
        terminalInput === "k"
      ) {
        this.detailScrollOffset = Math.max(0, this.detailScrollOffset - 1);
        this.refresh();
        return;
      }
      if (
        this.keybindings.matches(terminalInput, "tui.select.down") ||
        matchesKey(terminalInput, "down") ||
        terminalInput === "j"
      ) {
        const maxOffset = Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
        this.detailScrollOffset = Math.min(maxOffset, this.detailScrollOffset + 1);
        this.refresh();
        return;
      }
      if (this.keybindings.matches(terminalInput, "tui.select.pageUp") || matchesKey(terminalInput, "pageUp")) {
        this.detailScrollOffset = Math.max(0, this.detailScrollOffset - this.lastDetailPageSize);
        this.refresh();
        return;
      }
      if (this.keybindings.matches(terminalInput, "tui.select.pageDown") || matchesKey(terminalInput, "pageDown")) {
        const maxOffset = Math.max(0, this.lastDetailLineCount - this.lastDetailPageSize);
        this.detailScrollOffset = Math.min(maxOffset, this.detailScrollOffset + this.lastDetailPageSize);
        this.refresh();
        return;
      }
      return;
    }

    if (this.keybindings.matches(terminalInput, "tui.select.cancel") || matchesKey(terminalInput, "escape")) {
      this.done();
      return;
    }

    if (matchesKey(terminalInput, "tab")) {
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

    if (matchesKey(terminalInput, "ctrl+u")) {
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

    if (this.keybindings.matches(terminalInput, "tui.select.confirm") || matchesKey(terminalInput, "enter")) {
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
        const selected = this.selectedItem();
        if (selected) {
          this.openDetail(selected);
        }
      }
      return;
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
      this.moveSelection(-this.listPageStep());
      this.refresh();
      return;
    }
    if (this.keybindings.matches(terminalInput, "tui.select.pageDown") || matchesKey(terminalInput, "pageDown")) {
      this.moveSelection(this.listPageStep());
      this.refresh();
      return;
    }

    const prevKey = this.mode === "categories" ? this.selectedCategory()?.category : this.selectedItem()?.id;
    const prevQuery = this.searchInput.getValue();
    this.searchInput.handleInput(terminalInput);
    if (this.searchInput.getValue() !== prevQuery) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      this.recomputeLists(prevKey);
    }
    this.refresh();
  }

  private headerUsageBadge(): string {
    const report = this.report;
    const parts: string[] = [];
    if (report.reportedTokens != null && report.contextWindow != null && report.contextWindow > 0) {
      const pct = report.contextPercent != null ? ` (${formatPercent(report.contextPercent)})` : "";
      parts.push(`${formatTokens(report.reportedTokens)}/${formatTokens(report.contextWindow)}${pct}`);
    } else if (report.reportedTokens != null) {
      parts.push(`${formatTokens(report.reportedTokens)} tok`);
    } else {
      parts.push(`est. ${formatTokens(report.estimatedTotalTokens)} tok`);
    }
    parts.push(`${report.messageCount} ${report.messageCount === 1 ? "msg" : "msgs"}`);
    if (report.compacted) parts.push("compacted");
    return parts.join(" · ");
  }

  private tokenColor(percent: number): "error" | "warning" | "accent" | "text" {
    if (percent >= 25) return "error";
    if (percent >= 12) return "warning";
    if (percent >= 5) return "accent";
    return "text";
  }

  private renderSummaryBar(contentWidth: number): string {
    const theme = this.theme;
    const segments = formatCategorySummarySegments(this.report.categories, 5);
    if (segments.length === 0) {
      return theme.fg("muted", "No active context items yet.");
    }
    const barBlocks = contentWidth >= 74 ? 5 : contentWidth >= 56 ? 3 : 0;
    const sep = theme.fg("dim", " · ");
    const rendered = segments.map((seg) => {
      const label = theme.fg("text", seg.category);
      const pct = theme.fg(this.tokenColor(seg.percent), formatPercent(seg.percent));
      const meter = barBlocks > 0 ? ` ${theme.fg("accent", renderBar(seg.percent, barBlocks))}` : "";
      return `${label} ${pct}${meter}`;
    });
    return truncateToWidth(rendered.join(sep), contentWidth, "…");
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }

    const box = createOverlayBox(this.theme, width);
    const query = this.searchInput.getValue().trim();
    const hasFilter = query.length > 0 || Boolean(this.categoryFilter);
    const hints = bloatShortcuts({
      mode: this.mode,
      expanded: Boolean(this.expandedItem),
      hasSelection: this.activeListLength() > 0,
      hasFilter,
    });
    const shortcutRows = layoutShortcutRows(hints, box.contentWidth, visibleWidth);
    const footerLines = shortcutRows.length + 2; // divider + rows + bottom border

    const lines: string[] = [box.topBorder(), this.renderHeader(box)];
    if (this.expandedItem) {
      this.renderExpandedDetail(lines, this.expandedItem, box, footerLines);
    } else {
      this.renderListView(lines, box, footerLines);
    }
    appendShortcutFooter(lines, this.theme, box, shortcutRows);
    lines.push(box.bottomBorder());

    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  private renderHeader(box: OverlayBox): string {
    const theme = this.theme;
    const headingBase = this.expandedItem
      ? `Context Bloat · ${this.expandedItem.category}`
      : this.categoryFilter
        ? `Context Bloat · ${this.categoryFilter}`
        : "Context Bloat";
    const title = theme.fg("accent", theme.bold(headingBase));
    const badge = theme.fg("dim", this.headerUsageBadge());
    const titleSpace = Math.max(1, box.contentWidth - visibleWidth(badge) - 1);
    const clippedTitle = truncateToWidth(title, titleSpace, "…");
    const headerGap = Math.max(1, box.contentWidth - visibleWidth(clippedTitle) - visibleWidth(badge));
    return box.frame(`${clippedTitle}${" ".repeat(headerGap)}${badge}`);
  }

  private renderExpandedDetail(lines: string[], entry: BloatItem, box: OverlayBox, footerLines: number): void {
    const theme = this.theme;
    lines.push(box.divider());
    const subheader = `${entry.seq === 0 ? "system" : `#${entry.seq}`} · ${formatTokens(entry.tokens)} tok (${formatPercent(entry.percent)}) · ${sanitizeMultilineText(entry.label)}`;
    lines.push(box.frame(theme.fg("accent", subheader)));
    lines.push(box.divider());

    const headerLines = lines.length;
    const bodyBudget = Math.max(3, this.maxOverlayRows() - headerLines - footerLines);

    const wrapped: string[] = [];
    for (const rawLine of entry.detailLines) {
      const chunks = wrapTextWithAnsi(rawLine || " ", box.contentWidth);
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
      lines.push(box.frame(theme.fg("text", line)));
    }
    if (needsStatus) {
      const start = this.detailScrollOffset + 1;
      const end = Math.min(wrapped.length, this.detailScrollOffset + pageSize);
      lines.push(box.frame(theme.fg("dim", `Lines ${start}–${end} of ${wrapped.length}`)));
    }
  }

  private renderListView(lines: string[], box: OverlayBox, footerLines: number): void {
    lines.push(box.divider());
    lines.push(box.frame(this.renderSummaryBar(box.contentWidth)));
    lines.push(box.divider());
    const inputLine = this.searchInput.render(box.contentWidth)[0] ?? "";
    lines.push(box.frame(inputLine));
    lines.push(box.divider());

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
      this.renderCategoriesList(lines, box.frame, box.contentWidth, listSlotBudget);
    } else {
      this.renderItemsList(lines, box.frame, box.contentWidth, listSlotBudget);
    }

    if (hasPreview && previewSectionBudget >= 3) {
      this.renderPreviewPane(lines, box, headerLines, bodyBudget);
    }
  }

  private renderPreviewPane(lines: string[], box: OverlayBox, headerLines: number, bodyBudget: number): void {
    const theme = this.theme;
    const usedByList = lines.length - headerLines;
    const availablePreview = Math.max(3, bodyBudget - usedByList);
    const previewContentBudget = Math.max(1, Math.min(5, availablePreview - 2));

    lines.push(box.divider());
    if (this.mode === "categories") {
      const cat = this.selectedCategory();
      if (!cat) return;
      lines.push(
        box.frame(
          theme.fg(
            "muted",
            `Top in ${cat.category} · ${formatTokens(cat.tokens)} tok (${formatPercent(cat.percent)}) · ${cat.count} ${cat.count === 1 ? "item" : "items"}`,
          ),
        ),
      );
      for (const entry of cat.topItems.slice(0, previewContentBudget)) {
        const tokStr = `${formatTokens(entry.tokens).padStart(5)} (${formatPercent(entry.percent).padStart(3)})`;
        const row = `${theme.fg(this.tokenColor(entry.percent), tokStr)}  ${theme.fg("text", sanitizeMultilineText(entry.label))}`;
        lines.push(box.frame(row));
      }
      return;
    }

    const selected = this.selectedItem();
    if (!selected) return;
    const meta = [
      `Preview · ${selected.category}`,
      ...(selected.seq > 0 ? [`#${selected.seq}`] : []),
      `${formatTokens(selected.tokens)} tok (${formatPercent(selected.percent)})`,
      ...(selected.lines > 0 ? [`${selected.lines}L`] : []),
      ...(selected.images > 0 ? [`${selected.images} img`] : []),
    ].join(" · ");
    lines.push(box.frame(theme.fg("muted", meta)));

    const rawWrapped: string[] = [];
    for (const rawLine of sanitizeMultilineText(selected.preview).split("\n")) {
      const chunks = wrapTextWithAnsi(rawLine || " ", box.contentWidth);
      rawWrapped.push(...(chunks.length > 0 ? chunks : [" "]));
    }

    const willTruncate = rawWrapped.length > previewContentBudget;
    const shownCount = willTruncate && previewContentBudget > 1 ? previewContentBudget - 1 : previewContentBudget;
    const { lines: visiblePreview, remaining } = previewLines(rawWrapped.join("\n"), shownCount);
    for (const line of visiblePreview) {
      lines.push(box.frame(theme.fg("text", line)));
    }
    if (remaining > 0 && shownCount < previewContentBudget) {
      lines.push(
        box.frame(
          theme.fg(
            "dim",
            `… (+${remaining} more ${remaining === 1 ? "line" : "lines"} · Enter to inspect)`,
          ),
        ),
      );
    }
  }

  private renderItemsList(
    lines: string[],
    frame: (content: string) => string,
    contentWidth: number,
    listSlotBudget: number,
  ): void {
    const theme = this.theme;
    const total = this.filteredItems.length;
    if (total === 0) {
      const query = this.searchInput.getValue().trim();
      const emptyMsg =
        this.report.items.length === 0
          ? "Active context is empty."
          : query
            ? `No context items match "${sanitizeMultilineText(query)}".`
            : "No items in this category.";
      lines.push(frame(theme.fg("muted", emptyMsg)));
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
      Math.min(11, Math.max(...slice.map((entry) => visibleWidth(entry.category)))),
    );
    const isTimeline = this.mode === "timeline";

    for (let index = 0; index < slice.length; index++) {
      const entry = slice[index]!;
      const isSelected = this.scrollOffset + index === this.selectedIndex;
      const prefix = isSelected ? theme.fg("accent", "▶ ") : "  ";
      const tokCol = formatTokens(entry.tokens).padStart(5);
      const pctCol = formatPercent(entry.percent).padStart(3);
      const metricPlain = isTimeline
        ? `${entry.seq === 0 ? "sys" : `#${entry.seq}`.padStart(3)} ${tokCol} (${pctCol}→${formatPercent(entry.cumulativePercent).padStart(4)})`
        : `${tokCol} (${pctCol})`;
      const metricStyled = theme.fg(this.tokenColor(entry.percent), metricPlain);

      const catClipped = truncateToWidth(entry.category, catWidth, "…");
      const catPad = " ".repeat(Math.max(1, catWidth - visibleWidth(catClipped) + 1));
      const catStyled = isSelected ? theme.fg("accent", theme.bold(catClipped)) : theme.fg("muted", catClipped);

      const suffixPlain =
        entry.images > 0
          ? `${entry.images}img`
          : entry.lines > 1
            ? `${entry.lines}L`
            : "";
      const suffixWidth = suffixPlain ? visibleWidth(suffixPlain) + 2 : 0;

      const usedWidth = 2 + visibleWidth(metricPlain) + 2 + visibleWidth(catClipped) + catPad.length;
      const labelSpace = Math.max(6, contentWidth - usedWidth - suffixWidth);
      const displayLabel =
        entry.role === "toolResult" && entry.label.startsWith(`${entry.category} `)
          ? entry.label.slice(entry.category.length + 1)
          : entry.label;
      const cleanLabel = singleLine(displayLabel, labelSpace + 20);
      const clippedLabel = truncateToWidth(cleanLabel, labelSpace, "…");
      const labelStyled = isSelected ? theme.fg("text", theme.bold(clippedLabel)) : theme.fg("text", clippedLabel);

      let row = `${prefix}${metricStyled}  ${catStyled}${catPad}${labelStyled}`;
      if (suffixPlain && contentWidth - visibleWidth(row) >= visibleWidth(suffixPlain) + 1) {
        const gap = contentWidth - visibleWidth(row) - visibleWidth(suffixPlain);
        row += `${" ".repeat(gap)}${theme.fg("dim", suffixPlain)}`;
      }
      lines.push(frame(row));
    }

    if (total > maxVisible) {
      const start = this.scrollOffset + 1;
      const end = Math.min(total, this.scrollOffset + maxVisible);
      lines.push(frame(theme.fg("dim", `Showing ${start}–${end} of ${total}`)));
    }
  }

  private renderCategoriesList(
    lines: string[],
    frame: (content: string) => string,
    contentWidth: number,
    listSlotBudget: number,
  ): void {
    const theme = this.theme;
    const total = this.filteredCategories.length;
    if (total === 0) {
      lines.push(frame(theme.fg("muted", "No matching categories.")));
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
      Math.min(16, Math.max(...slice.map((category) => visibleWidth(category.category)))),
    );
    const barWidth = contentWidth >= 68 ? 14 : contentWidth >= 52 ? 8 : 0;

    for (let index = 0; index < slice.length; index++) {
      const cat = slice[index]!;
      const isSelected = this.scrollOffset + index === this.selectedIndex;
      const prefix = isSelected ? theme.fg("accent", "▶ ") : "  ";
      const clippedName = truncateToWidth(cat.category, nameWidth, "…");
      const namePad = " ".repeat(Math.max(1, nameWidth - visibleWidth(clippedName) + 1));
      const styledName = isSelected ? theme.fg("accent", theme.bold(clippedName)) : theme.fg("text", clippedName);

      const tokCol = formatTokens(cat.tokens).padStart(5);
      const pctCol = formatPercent(cat.percent).padStart(3);
      const metric = theme.fg(this.tokenColor(cat.percent), `${tokCol} (${pctCol})`);

      let barPart = "";
      if (barWidth > 0) {
        const blocks = renderBar(cat.percent, barWidth);
        const pad = " ".repeat(Math.max(0, barWidth - blocks.length));
        barPart = `  ${theme.fg("accent", blocks)}${pad}`;
      }

      const metaPlain = `${cat.count} ${cat.count === 1 ? "item" : "items"} · max ${formatTokens(cat.maxItemTokens)}`;
      const base = `${prefix}${styledName}${namePad}${metric}${barPart}`;
      const remaining = contentWidth - visibleWidth(base) - 2;
      const metaPart =
        remaining >= 8 ? `  ${theme.fg("dim", truncateToWidth(metaPlain, remaining, "…"))}` : "";

      lines.push(frame(`${base}${metaPart}`));
    }

    if (total > maxVisible) {
      const start = this.scrollOffset + 1;
      const end = Math.min(total, this.scrollOffset + maxVisible);
      lines.push(frame(theme.fg("dim", `Showing ${start}–${end} of ${total} categories`)));
    }
  }
}
