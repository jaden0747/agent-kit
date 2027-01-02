import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Focusable,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  appendShortcutFooter,
  createOverlayBox,
  layoutShortcutRows,
  maxOverlayRows,
  type ShortcutHint,
} from "../overlay-ui.ts";
import { sanitizeInlineText, sanitizeMultilineText } from "../terminal-text.ts";
import { buildArmedAsk, type ArmedAsk, type DiffHunk } from "./ask.ts";
import type { DiffFileCategory } from "./classify.ts";
import type { DiffFileEntry, DiffFileStatus, DiffSnapshot, FileDiffContent } from "./git.ts";
import { nextDiffBaseMode, type DiffBaseMode } from "./prefs.ts";
import type { TurnDiffEntry } from "./turns.ts";

export type DiffOverlayResult =
  | { type: "close" }
  | { type: "arm"; ask: ArmedAsk };

export interface DiffOverlayOptions {
  initialSnapshot: DiffSnapshot;
  turns: readonly TurnDiffEntry[];
  armedPath?: string;
  loadSnapshot: (base: DiffBaseMode) => Promise<DiffSnapshot>;
  loadFileHunks: (snapshot: DiffSnapshot, file: DiffFileEntry) => Promise<FileDiffContent>;
  onBaseChange?: (base: DiffBaseMode) => void;
  onDisarm?: () => void;
}

interface DisplayFileItem {
  key: string;
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  added: number;
  removed: number;
  binary: boolean;
  category: DiffFileCategory;
  preSession: boolean;
  workingFile?: DiffFileEntry;
  turnHunks?: DiffHunk[];
  turnNote?: string;
}

type ListRow =
  | { kind: "section"; section: "noise" | "preSession"; label: string; expanded: boolean }
  | { kind: "file"; item: DisplayFileItem };

interface FormattedHunkLine {
  kind: "hunk" | "add" | "del" | "ctx" | "meta";
  oldNum: string;
  newNum: string;
  text: string;
}

function formatHunksForDisplay(hunks: readonly DiffHunk[]): FormattedHunkLine[] {
  const out: FormattedHunkLine[] = [];
  for (const hunk of hunks) {
    out.push({ kind: "hunk", oldNum: "", newNum: "", text: sanitizeInlineText(hunk.header) });
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const rawLine of hunk.lines) {
      const cleaned = sanitizeMultilineText(rawLine).replace(/\t/g, "   ");
      if (cleaned.startsWith("+")) {
        out.push({ kind: "add", oldNum: "", newNum: String(newLine), text: cleaned.slice(1) });
        newLine += 1;
      } else if (cleaned.startsWith("-")) {
        out.push({ kind: "del", oldNum: String(oldLine), newNum: "", text: cleaned.slice(1) });
        oldLine += 1;
      } else if (cleaned.startsWith("\\")) {
        out.push({ kind: "meta", oldNum: "", newNum: "", text: cleaned });
      } else {
        const content = cleaned.startsWith(" ") ? cleaned.slice(1) : cleaned;
        out.push({ kind: "ctx", oldNum: String(oldLine), newNum: String(newLine), text: content });
        oldLine += 1;
        newLine += 1;
      }
    }
  }
  return out;
}

function statusColor(status: DiffFileStatus): "toolDiffAdded" | "toolDiffRemoved" | "warning" | "accent" {
  if (status === "A" || status === "?") return "toolDiffAdded";
  if (status === "D") return "toolDiffRemoved";
  if (status === "R") return "accent";
  return "warning";
}

function fileDisplayPath(item: DisplayFileItem): string {
  const cleanPath = sanitizeInlineText(item.path);
  if (item.oldPath && item.oldPath !== item.path) {
    return `${sanitizeInlineText(item.oldPath)} → ${cleanPath}`;
  }
  return cleanPath;
}

export class DiffOverlay implements Focusable {
  capturesViewportInput = true;

  private _focused = false;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly done: (result: DiffOverlayResult) => void;
  private readonly options: DiffOverlayOptions;
  private readonly searchInput: Input;

  private snapshot: DiffSnapshot;
  private readonly turns: readonly TurnDiffEntry[];
  // -1 means working tree; >= 0 indexes into this.turns
  private turnIndex = -1;
  private armedPath: string | undefined;

  private view: "list" | "detail" = "list";
  private filterActive = false;
  private noiseExpanded = false;
  private preSessionExpanded = false;
  private selectedIndex = 0;
  private listScrollOffset = 0;
  private detailScrollOffset = 0;
  private lastDetailViewportRows = 8;
  private lastListCapacity = 6;

  private loadingSnapshot = false;
  private loadingFileKey: string | undefined;
  private statusNotice: string | undefined;
  private snapshotToken = 0;
  private hunkToken = 0;
  private turnToken = 0;
  private arming = false;
  private closed = false;

  private readonly hunkCache = new Map<string, FileDiffContent>();
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    done: (result: DiffOverlayResult) => void,
    options: DiffOverlayOptions,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.options = options;
    this.snapshot = options.initialSnapshot;
    this.turns = options.turns;
    this.armedPath = options.armedPath;

    this.searchInput = new Input({
      prompt: "/ ",
      placeholder: "Filter paths...",
      placeholderStyle: (text) => this.theme.fg("dim", text),
    });

    this.autoExpandWhenPrimaryEmpty();
    this.prefetchSelectedHunks();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value && this.filterActive;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.searchInput.invalidate?.();
  }

  dispose(): void {
    this.closed = true;
    this.snapshotToken += 1;
    this.turnToken += 1;
    this.hunkToken += 1;
    this.loadingFileKey = undefined;
  }

  private finish(result: DiffOverlayResult): void {
    if (this.closed) return;
    this.closed = true;
    this.snapshotToken += 1;
    this.turnToken += 1;
    this.hunkToken += 1;
    this.loadingFileKey = undefined;
    this.done(result);
  }

  private refresh(): void {
    if (this.closed) return;
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.tui.requestRender();
  }

  private activeTurn(): TurnDiffEntry | undefined {
    return this.turnIndex >= 0 ? this.turns[this.turnIndex] : undefined;
  }

  private sourceBaseLabel(): string {
    const turn = this.activeTurn();
    if (turn) return `Turn #${turn.turnNumber}`;
    return this.snapshot.baseLabel;
  }

  private currentItems(): DisplayFileItem[] {
    const turn = this.activeTurn();
    if (turn) {
      return turn.files.map((file) => ({
        key: `turn:${turn.turnNumber}:${file.path}`,
        path: file.path,
        status: file.status,
        added: file.added,
        removed: file.removed,
        binary: false,
        category: file.category,
        preSession: false,
        turnHunks: file.hunks,
        turnNote: file.summaryNote,
      }));
    }

    return this.snapshot.files.map((file) => ({
      key: `work:${this.snapshot.base}:${this.snapshot.baseRef ?? ""}:${file.path}`,
      path: file.path,
      oldPath: file.oldPath,
      status: file.status,
      added: file.added,
      removed: file.removed,
      binary: file.binary,
      category: file.category,
      preSession: file.preSession,
      workingFile: file,
    }));
  }

  private autoExpandWhenPrimaryEmpty(): void {
    const items = this.currentItems();
    const hasPrimary = items.some((item) => !item.preSession && item.category === "source");
    if (!hasPrimary) {
      const hasNoise = items.some((item) => !item.preSession && item.category !== "source");
      const hasPreSession = items.some((item) => item.preSession);
      if (hasNoise) this.noiseExpanded = true;
      else if (hasPreSession) this.preSessionExpanded = true;
    }
  }

  private buildRows(): ListRow[] {
    const items = this.currentItems();
    const query = this.searchInput.getValue().trim().toLowerCase();

    if (query) {
      return items
        .filter((item) => {
          const path = item.path.toLowerCase();
          const oldPath = item.oldPath?.toLowerCase() ?? "";
          return path.includes(query) || oldPath.includes(query);
        })
        .map((item) => ({ kind: "file", item }));
    }

    const primary: DisplayFileItem[] = [];
    const noise: DisplayFileItem[] = [];
    const preSession: DisplayFileItem[] = [];

    for (const item of items) {
      if (item.preSession) {
        preSession.push(item);
      } else if (item.category !== "source") {
        noise.push(item);
      } else {
        primary.push(item);
      }
    }

    const rows: ListRow[] = primary.map((item) => ({ kind: "file", item }));

    if (noise.length > 0) {
      const tests = noise.filter((f) => f.category === "test").length;
      const generated = noise.length - tests;
      const parts: string[] = [];
      if (tests > 0) parts.push(`${tests} test${tests === 1 ? "" : "s"}`);
      if (generated > 0) parts.push(`${generated} generated`);
      rows.push({
        kind: "section",
        section: "noise",
        expanded: this.noiseExpanded,
        label: `Noise (${parts.join(", ")})`,
      });
      if (this.noiseExpanded) {
        for (const item of noise) rows.push({ kind: "file", item });
      }
    }

    if (preSession.length > 0) {
      rows.push({
        kind: "section",
        section: "preSession",
        expanded: this.preSessionExpanded,
        label: `Pre-session (${preSession.length} file${preSession.length === 1 ? "" : "s"})`,
      });
      if (this.preSessionExpanded) {
        for (const item of preSession) rows.push({ kind: "file", item });
      }
    }

    return rows;
  }

  private clampSelection(rows: readonly ListRow[]): number {
    if (rows.length === 0) {
      this.selectedIndex = 0;
      return -1;
    }
    this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, rows.length - 1));
    return this.selectedIndex;
  }

  private selectedRow(rows = this.buildRows()): ListRow | undefined {
    const idx = this.clampSelection(rows);
    return idx >= 0 ? rows[idx] : undefined;
  }

  private selectedFile(rows = this.buildRows()): DisplayFileItem | undefined {
    const row = this.selectedRow(rows);
    return row?.kind === "file" ? row.item : undefined;
  }

  private getFileContent(item: DisplayFileItem): FileDiffContent | undefined {
    if (item.turnHunks !== undefined) {
      return {
        path: item.path,
        hunks: item.turnHunks,
        binary: false,
        emptyReason: item.turnHunks.length === 0 ? (item.turnNote ?? "No textual diff recorded") : undefined,
      };
    }
    return this.hunkCache.get(item.key);
  }

  private prefetchSelectedHunks(): void {
    if (this.closed || this.loadingSnapshot) return;
    const file = this.selectedFile();
    if (!file || !file.workingFile) return;
    if (this.hunkCache.has(file.key) || this.loadingFileKey === file.key) return;

    const token = ++this.hunkToken;
    const snapToken = this.snapshotToken;
    const snap = this.snapshot;
    const workingFile = file.workingFile;
    this.loadingFileKey = file.key;

    void this.options
      .loadFileHunks(snap, workingFile)
      .then((content) => {
        if (this.closed || this.loadingSnapshot || token !== this.hunkToken || snapToken !== this.snapshotToken) return;
        if (this.loadingFileKey === file.key) this.loadingFileKey = undefined;
        this.hunkCache.set(file.key, content);
        this.refresh();
      })
      .catch(() => {
        if (this.closed || this.loadingSnapshot || token !== this.hunkToken || snapToken !== this.snapshotToken) return;
        if (this.loadingFileKey === file.key) this.loadingFileKey = undefined;
        this.hunkCache.set(file.key, {
          path: file.path,
          hunks: [],
          binary: false,
          emptyReason: "Unable to load diff",
        });
        this.refresh();
      });
  }

  private async ensureContentAndArm(item: DisplayFileItem): Promise<void> {
    if (this.closed || this.arming || (this.loadingSnapshot && item.workingFile)) return;

    if (this.armedPath === item.path) {
      this.armedPath = undefined;
      this.statusNotice = `Disarmed ${sanitizeInlineText(item.path)}`;
      this.options.onDisarm?.();
      this.refresh();
      return;
    }

    const snapToken = this.snapshotToken;
    const turnTok = this.turnToken;
    const baseLabel = this.sourceBaseLabel();
    const repoRoot = this.snapshot.repoRoot;
    const snap = this.snapshot;

    this.arming = true;
    try {
      let content = this.getFileContent(item);
      if (!content && item.workingFile) {
        const armHunkToken = ++this.hunkToken;
        this.loadingFileKey = item.key;
        this.refresh();
        try {
          content = await this.options.loadFileHunks(snap, item.workingFile);
        } catch {
          content = { path: item.path, hunks: [], binary: false, emptyReason: "Unable to load diff" };
        } finally {
          if (
            !this.closed &&
            !this.loadingSnapshot &&
            armHunkToken === this.hunkToken &&
            snapToken === this.snapshotToken &&
            turnTok === this.turnToken &&
            this.loadingFileKey === item.key
          ) {
            this.loadingFileKey = undefined;
          }
        }
        // Abort if the overlay closed, reloaded, changed turn (including wrap-around), or moved to another fetch.
        if (
          this.closed ||
          this.loadingSnapshot ||
          armHunkToken !== this.hunkToken ||
          snapToken !== this.snapshotToken ||
          turnTok !== this.turnToken
        ) {
          return;
        }
        this.hunkCache.set(item.key, content);
      }

      if (
        this.closed ||
        (this.loadingSnapshot && item.workingFile) ||
        snapToken !== this.snapshotToken ||
        turnTok !== this.turnToken
      ) {
        return;
      }

      if (!content || content.binary || content.hunks.length === 0) {
        this.statusNotice = sanitizeInlineText(content?.emptyReason ?? "No textual hunks to attach");
        this.refresh();
        return;
      }

      const ask = buildArmedAsk(item.path, repoRoot, content.hunks, { baseLabel });
      this.armedPath = item.path;
      this.finish({ type: "arm", ask });
    } finally {
      this.arming = false;
    }
  }

  private reloadWorkingTree(base: DiffBaseMode, announce?: string): void {
    const token = ++this.snapshotToken;
    this.turnToken += 1;
    this.hunkToken += 1;
    this.loadingFileKey = undefined;
    this.loadingSnapshot = true;
    this.statusNotice = announce;
    this.turnIndex = -1;
    this.hunkCache.clear();
    this.refresh();

    void this.options
      .loadSnapshot(base)
      .then((nextSnapshot) => {
        if (this.closed || token !== this.snapshotToken) return;
        this.loadingSnapshot = false;
        this.hunkToken += 1;
        this.loadingFileKey = undefined;
        this.hunkCache.clear();
        this.snapshot = nextSnapshot;
        this.selectedIndex = 0;
        this.listScrollOffset = 0;
        this.detailScrollOffset = 0;
        this.view = "list";
        this.statusNotice = nextSnapshot.error ? undefined : announce;
        this.autoExpandWhenPrimaryEmpty();
        this.prefetchSelectedHunks();
        this.refresh();
      })
      .catch((err) => {
        if (this.closed || token !== this.snapshotToken) return;
        this.loadingSnapshot = false;
        this.statusNotice = err instanceof Error ? err.message : "Failed to refresh diff";
        this.refresh();
      });
  }

  private cycleBase(): void {
    const next = nextDiffBaseMode(this.snapshot.base, Boolean(this.snapshot.defaultBranch));
    this.options.onBaseChange?.(next);
    this.reloadWorkingTree(next);
  }

  private cycleTurn(): void {
    if (this.turns.length === 0) {
      this.statusNotice = "No turn edits recorded in this session";
      this.refresh();
      return;
    }
    this.turnToken += 1;
    this.hunkToken += 1;
    this.loadingFileKey = undefined;
    if (this.turnIndex < 0) {
      this.turnIndex = 0;
    } else if (this.turnIndex + 1 < this.turns.length) {
      this.turnIndex += 1;
    } else {
      this.turnIndex = -1;
    }
    this.selectedIndex = 0;
    this.listScrollOffset = 0;
    this.detailScrollOffset = 0;
    this.view = "list";
    this.statusNotice = undefined;
    this.autoExpandWhenPrimaryEmpty();
    this.prefetchSelectedHunks();
    this.refresh();
  }

  private moveSelection(delta: number): void {
    const rows = this.buildRows();
    if (rows.length === 0) return;
    this.selectedIndex = Math.max(0, Math.min(rows.length - 1, this.selectedIndex + delta));
    this.statusNotice = undefined;
    this.prefetchSelectedHunks();
  }

  private moveDetailFile(delta: number): void {
    const rows = this.buildRows();
    let idx = this.clampSelection(rows) + delta;
    while (idx >= 0 && idx < rows.length) {
      if (rows[idx].kind === "file") {
        this.selectedIndex = idx;
        this.detailScrollOffset = 0;
        this.statusNotice = undefined;
        this.prefetchSelectedHunks();
        this.refresh();
        return;
      }
      idx += delta;
    }
  }

  private maxRows(): number {
    return maxOverlayRows(this.tui, 0.86, 12);
  }

  private scrollDetail(delta: number, totalLines: number): void {
    const viewport = Math.max(1, this.lastDetailViewportRows);
    const maxOffset = Math.max(0, totalLines - viewport);
    this.detailScrollOffset = Math.max(0, Math.min(maxOffset, this.detailScrollOffset + delta));
  }

  handleInput(terminalInput: string): void {
    if (matchesKey(terminalInput, "ctrl+c")) {
      this.finish({ type: "close" });
      return;
    }

    if (this.filterActive) {
      if (this.keybindings.matches(terminalInput, "tui.select.cancel") || matchesKey(terminalInput, "escape")) {
        this.filterActive = false;
        this.searchInput.focused = false;
        this.searchInput.setValue("");
        this.selectedIndex = 0;
        this.listScrollOffset = 0;
        this.prefetchSelectedHunks();
        this.refresh();
        return;
      }
      if (this.keybindings.matches(terminalInput, "tui.select.confirm") || matchesKey(terminalInput, "enter")) {
        this.filterActive = false;
        this.searchInput.focused = false;
        this.refresh();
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
      const before = this.searchInput.getValue();
      this.searchInput.handleInput(terminalInput);
      if (this.searchInput.getValue() !== before) {
        this.selectedIndex = 0;
        this.listScrollOffset = 0;
        this.prefetchSelectedHunks();
      }
      this.refresh();
      return;
    }

    if (this.view === "detail") {
      this.handleDetailInput(terminalInput);
      return;
    }

    this.handleListInput(terminalInput);
  }

  private handleDetailInput(input: string): void {
    if (
      this.keybindings.matches(input, "tui.select.cancel") ||
      matchesKey(input, "escape") ||
      matchesKey(input, "left") ||
      matchesKey(input, "backspace") ||
      input === "h"
    ) {
      this.view = "list";
      this.detailScrollOffset = 0;
      this.refresh();
      return;
    }
    if (input === "q") {
      this.finish({ type: "close" });
      return;
    }

    const file = this.selectedFile();
    const content = file ? this.getFileContent(file) : undefined;
    const totalLines = content ? formatHunksForDisplay(content.hunks).length : 0;
    const viewport = Math.max(1, this.lastDetailViewportRows);
    const page = Math.max(1, viewport - 1);

    if (this.keybindings.matches(input, "tui.select.up") || matchesKey(input, "up") || input === "k") {
      this.scrollDetail(-1, totalLines);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(input, "tui.select.down") || matchesKey(input, "down") || input === "j") {
      this.scrollDetail(1, totalLines);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(input, "tui.select.pageUp") || matchesKey(input, "pageUp") || matchesKey(input, "ctrl+u")) {
      this.scrollDetail(-page, totalLines);
      this.refresh();
      return;
    }
    if (
      this.keybindings.matches(input, "tui.select.pageDown") ||
      matchesKey(input, "pageDown") ||
      matchesKey(input, "ctrl+d") ||
      input === " "
    ) {
      this.scrollDetail(page, totalLines);
      this.refresh();
      return;
    }
    if (input === "g" || matchesKey(input, "home")) {
      this.detailScrollOffset = 0;
      this.refresh();
      return;
    }
    if (input === "G" || matchesKey(input, "end")) {
      this.detailScrollOffset = Math.max(0, totalLines - viewport);
      this.refresh();
      return;
    }
    if (input === "[" || input === "p") {
      this.moveDetailFile(-1);
      return;
    }
    if (input === "]" || input === "n") {
      this.moveDetailFile(1);
      return;
    }
    if (input === "a" && file) {
      void this.ensureContentAndArm(file);
    }
  }

  private handleListInput(input: string): void {
    if (this.keybindings.matches(input, "tui.select.cancel") || matchesKey(input, "escape") || input === "q") {
      if (this.searchInput.getValue().trim() && input !== "q") {
        this.searchInput.setValue("");
        this.selectedIndex = 0;
        this.listScrollOffset = 0;
        this.prefetchSelectedHunks();
        this.refresh();
        return;
      }
      this.finish({ type: "close" });
      return;
    }

    if (input === "/") {
      this.filterActive = true;
      this.searchInput.focused = this._focused;
      this.refresh();
      return;
    }

    if (this.keybindings.matches(input, "tui.select.up") || matchesKey(input, "up") || input === "k") {
      this.moveSelection(-1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(input, "tui.select.down") || matchesKey(input, "down") || input === "j") {
      this.moveSelection(1);
      this.refresh();
      return;
    }
    if (this.keybindings.matches(input, "tui.select.pageUp") || matchesKey(input, "pageUp") || matchesKey(input, "ctrl+u")) {
      this.moveSelection(-Math.max(1, this.lastListCapacity));
      this.refresh();
      return;
    }
    if (this.keybindings.matches(input, "tui.select.pageDown") || matchesKey(input, "pageDown") || matchesKey(input, "ctrl+d")) {
      this.moveSelection(Math.max(1, this.lastListCapacity));
      this.refresh();
      return;
    }

    if (
      this.keybindings.matches(input, "tui.select.confirm") ||
      matchesKey(input, "enter") ||
      matchesKey(input, "right") ||
      input === "l"
    ) {
      const row = this.selectedRow();
      if (!row) return;
      if (row.kind === "section") {
        if (row.section === "noise") this.noiseExpanded = !this.noiseExpanded;
        else this.preSessionExpanded = !this.preSessionExpanded;
        this.clampSelection(this.buildRows());
        this.prefetchSelectedHunks();
        this.refresh();
        return;
      }
      this.view = "detail";
      this.detailScrollOffset = 0;
      this.prefetchSelectedHunks();
      this.refresh();
      return;
    }

    if (input === "a") {
      const file = this.selectedFile();
      if (file) void this.ensureContentAndArm(file);
      return;
    }

    if (input === "b") {
      this.cycleBase();
      return;
    }

    if (input === "t") {
      this.cycleTurn();
      return;
    }

    if (input === "n") {
      this.noiseExpanded = !this.noiseExpanded;
      this.clampSelection(this.buildRows());
      this.prefetchSelectedHunks();
      this.refresh();
      return;
    }

    if (input === "p") {
      this.preSessionExpanded = !this.preSessionExpanded;
      this.clampSelection(this.buildRows());
      this.prefetchSelectedHunks();
      this.refresh();
      return;
    }

    if (input === "r") {
      this.reloadWorkingTree(this.snapshot.base, "Refreshed");
    }
  }

  private renderHeaderLine(contentWidth: number): string {
    const turn = this.activeTurn();
    const repoLabel = sanitizeInlineText(this.snapshot.repoName);
    const baseLabel = sanitizeInlineText(this.snapshot.baseLabel);
    const leftText = turn
      ? `${this.theme.bold("Diff")} ${this.theme.fg("dim", "·")} ${this.theme.fg("accent", `Turn #${turn.turnNumber}`)} ${this.theme.fg("dim", `(${sanitizeInlineText(turn.promptPreview)})`)}`
      : `${this.theme.bold("Diff")} ${this.theme.fg("dim", "·")} ${this.theme.fg("text", repoLabel)} ${this.theme.fg("dim", `(${baseLabel})`)}`;

    const totalAdded = turn ? turn.totalAdded : this.snapshot.totalAdded;
    const totalRemoved = turn ? turn.totalRemoved : this.snapshot.totalRemoved;
    const fileCount = turn ? turn.files.length : this.snapshot.files.length;

    const statsParts: string[] = [];
    if (this.loadingSnapshot) {
      statsParts.push(this.theme.fg("dim", "loading…"));
    } else {
      statsParts.push(
        `${this.theme.fg("toolDiffAdded", `+${totalAdded}`)} ${this.theme.fg("toolDiffRemoved", `-${totalRemoved}`)} ${this.theme.fg("dim", `· ${fileCount} file${fileCount === 1 ? "" : "s"}`)}`,
      );
    }
    if (this.armedPath) {
      statsParts.push(this.theme.fg("accent", `★ armed`));
    }
    const rightText = statsParts.join(this.theme.fg("dim", " · "));
    const rightWidth = visibleWidth(rightText);

    if (rightWidth + 4 >= contentWidth) {
      return truncateToWidth(leftText, contentWidth, "…");
    }
    const maxLeft = Math.max(1, contentWidth - rightWidth - 2);
    const truncatedLeft = visibleWidth(leftText) > maxLeft ? truncateToWidth(leftText, maxLeft, "…") : leftText;
    const gap = Math.max(1, contentWidth - visibleWidth(truncatedLeft) - rightWidth);
    return `${truncatedLeft}${" ".repeat(gap)}${rightText}`;
  }

  private renderHunkLine(line: FormattedHunkLine, contentWidth: number, numWidth: number): string {
    if (line.kind === "hunk") {
      return this.theme.fg("accent", truncateToWidth(line.text, contentWidth, "…"));
    }
    if (line.kind === "meta") {
      return this.theme.fg("dim", truncateToWidth(line.text, contentWidth, "…"));
    }
    const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
    const numStr = (line.kind === "add" ? line.newNum : line.oldNum).padStart(numWidth, " ");
    const prefix = `${numStr} ${marker} `;
    const textBudget = Math.max(1, contentWidth - prefix.length);
    const body = truncateToWidth(line.text, textBudget, "…");
    const full = `${prefix}${body}`;

    if (line.kind === "add") return this.theme.fg("toolDiffAdded", full);
    if (line.kind === "del") return this.theme.fg("toolDiffRemoved", full);
    return this.theme.fg("toolDiffContext", full);
  }

  private renderDetailView(width: number): string[] {
    const box = createOverlayBox(this.theme, width);
    const file = this.selectedFile();
    const isArmed = Boolean(file && this.armedPath === file.path);

    const shortcuts: ShortcutHint[] = [
      { key: "↑/↓", label: "scroll" },
      { key: "PgUp/Dn", label: "page" },
      { key: "[/]", label: "prev/next file" },
      { key: "a", label: isArmed ? "disarm" : "arm for prompt" },
      { key: "Esc", label: "back" },
      { key: "q", label: "close" },
    ];
    const shortcutRows = layoutShortcutRows(shortcuts, box.contentWidth, visibleWidth);

    const lines: string[] = [box.topBorder(), box.frame(this.renderHeaderLine(box.contentWidth)), box.divider()];

    if (!file) {
      lines.push(box.frame(this.theme.fg("dim", "No file selected.")));
      appendShortcutFooter(lines, this.theme, box, shortcutRows);
      lines.push(box.bottomBorder());
      return lines;
    }

    const content = this.getFileContent(file);
    const formatted = content ? formatHunksForDisplay(content.hunks) : [];
    const hasTruncatedNote = Boolean(content?.truncated && formatted.length > 0);
    const hasNotice = Boolean(this.statusNotice);
    // Fixed chrome: topBorder, header, divider, fileTitle, divider, footer divider, bottomBorder (7)
    // + shortcutRows + optional truncated/statusNotice lines.
    const chromeRows = 7 + shortcutRows.length + (hasTruncatedNote ? 1 : 0) + (hasNotice ? 1 : 0);
    const viewportRows = Math.max(1, this.maxRows() - chromeRows);
    this.lastDetailViewportRows = viewportRows;

    const maxOffset = Math.max(0, formatted.length - viewportRows);
    if (this.detailScrollOffset > maxOffset) this.detailScrollOffset = maxOffset;

    const badge = this.theme.fg(statusColor(file.status), file.status);
    const star = isArmed ? `${this.theme.fg("accent", "★")} ` : "";
    const stats = file.binary
      ? this.theme.fg("dim", "binary")
      : `${this.theme.fg("toolDiffAdded", `+${file.added}`)} ${this.theme.fg("toolDiffRemoved", `-${file.removed}`)}`;
    const scrollInfo =
      formatted.length > viewportRows
        ? this.theme.fg(
            "dim",
            ` ${this.detailScrollOffset + 1}-${Math.min(formatted.length, this.detailScrollOffset + viewportRows)}/${formatted.length}`,
          )
        : "";
    const rightMeta = `${stats}${scrollInfo}`;
    const rightWidth = visibleWidth(rightMeta);
    const nameBudget = Math.max(1, box.contentWidth - rightWidth - 6);
    const displayName = truncateToWidth(fileDisplayPath(file), nameBudget, "…");
    const fileLeft = `${star}${badge} ${this.theme.bold(displayName)}`;
    const gap = Math.max(1, box.contentWidth - visibleWidth(fileLeft) - rightWidth);
    lines.push(box.frame(`${fileLeft}${" ".repeat(gap)}${rightMeta}`));
    lines.push(box.divider());

    if (!content) {
      lines.push(box.frame(this.theme.fg("dim", "Loading diff…")));
    } else if (formatted.length === 0) {
      lines.push(box.frame(this.theme.fg("dim", sanitizeInlineText(content.emptyReason ?? "No textual diff"))));
    } else {
      const visibleSlice = formatted.slice(this.detailScrollOffset, this.detailScrollOffset + viewportRows);
      let maxNumDigits = 2;
      for (const row of visibleSlice) {
        if (row.oldNum.length > maxNumDigits) maxNumDigits = row.oldNum.length;
        if (row.newNum.length > maxNumDigits) maxNumDigits = row.newNum.length;
      }
      for (const row of visibleSlice) {
        lines.push(box.frame(this.renderHunkLine(row, box.contentWidth, maxNumDigits)));
      }
      if (hasTruncatedNote) {
        lines.push(box.frame(this.theme.fg("warning", "Preview truncated (file exceeds 64 KiB / 600 lines)")));
      }
    }

    if (this.statusNotice) {
      lines.push(box.frame(this.theme.fg("warning", sanitizeInlineText(this.statusNotice))));
    }

    appendShortcutFooter(lines, this.theme, box, shortcutRows);
    lines.push(box.bottomBorder());
    return lines;
  }

  private renderListView(width: number): string[] {
    const box = createOverlayBox(this.theme, width);
    const rows = this.buildRows();
    const selectedIdx = this.clampSelection(rows);
    const selectedFile = this.selectedFile(rows);
    const isArmed = Boolean(selectedFile && this.armedPath === selectedFile.path);

    const shortcuts: ShortcutHint[] = [
      { key: "↑/↓", label: "move" },
      { key: "Enter", label: "hunks" },
      { key: "a", label: isArmed ? "disarm" : "arm" },
      { key: "b", label: "base" },
      { key: "t", label: this.turns.length > 0 ? `turns (${this.turns.length})` : "turns" },
      { key: "n/p", label: "noise/pre" },
      { key: "/", label: "filter" },
      { key: "r", label: "refresh" },
      { key: "Esc", label: "close" },
    ];
    const shortcutRows = layoutShortcutRows(shortcuts, box.contentWidth, visibleWidth);

    const hasFilterRow = this.filterActive || this.searchInput.getValue().trim().length > 0;
    const hasTruncatedBanner = Boolean(this.snapshot.truncatedFiles && !this.activeTurn());
    const hasNotice = Boolean(this.statusNotice);
    const maxBudget = this.maxRows();

    // Base chrome: topBorder, header, divider, footer divider, bottomBorder (5) + shortcuts + optional rows.
    const baseChrome = 5 + shortcutRows.length + (hasFilterRow ? 1 : 0) + (hasTruncatedBanner ? 1 : 0) + (hasNotice ? 1 : 0);
    // Show inline preview (divider + up to 5 rows = 6 lines) only when at least 3 list rows still fit.
    const hasPreview = Boolean(selectedFile && !(this.snapshot.error && !this.activeTurn()) && maxBudget - baseChrome >= 9);
    const previewReserve = hasPreview ? 6 : 0;

    let listCapacity = Math.max(1, maxBudget - baseChrome - previewReserve);
    if (rows.length > listCapacity) {
      // Reserve 1 row for the "Showing X-Y of Z" pagination indicator.
      listCapacity = Math.max(1, listCapacity - 1);
    }
    this.lastListCapacity = listCapacity;

    if (selectedIdx >= 0) {
      if (selectedIdx < this.listScrollOffset) {
        this.listScrollOffset = selectedIdx;
      } else if (selectedIdx >= this.listScrollOffset + listCapacity) {
        this.listScrollOffset = selectedIdx - listCapacity + 1;
      }
    } else {
      this.listScrollOffset = 0;
    }

    const lines: string[] = [box.topBorder(), box.frame(this.renderHeaderLine(box.contentWidth)), box.divider()];

    if (hasFilterRow) {
      const renderedInput = this.searchInput.render(box.contentWidth)[0] ?? "";
      lines.push(box.frame(renderedInput));
    }

    if (this.snapshot.error && !this.activeTurn()) {
      lines.push(box.frame(this.theme.fg("error", sanitizeInlineText(this.snapshot.error))));
    } else if (rows.length === 0) {
      const emptyMsg = this.searchInput.getValue().trim()
        ? "No changed files match filter."
        : this.activeTurn()
          ? "No file edits in this turn."
          : "Working tree is clean.";
      lines.push(box.frame(this.theme.fg("dim", emptyMsg)));
    } else {
      const visibleRows = rows.slice(this.listScrollOffset, this.listScrollOffset + listCapacity);
      for (let i = 0; i < visibleRows.length; i += 1) {
        const absoluteIdx = this.listScrollOffset + i;
        const row = visibleRows[i];
        const isSelected = absoluteIdx === selectedIdx;
        const cursor = isSelected ? this.theme.fg("accent", "❯") : " ";

        if (row.kind === "section") {
          const arrow = row.expanded ? "▾" : "▸";
          const hint = row.section === "noise" ? "n" : "p";
          const text = `${cursor} ${this.theme.fg("muted", `${arrow} ${row.label}`)} ${this.theme.fg("dim", `[${hint}]`)}`;
          lines.push(box.frame(text));
          continue;
        }

        const item = row.item;
        const armedMark = this.armedPath === item.path ? `${this.theme.fg("accent", "★")} ` : "";
        const statusBadge = this.theme.fg(statusColor(item.status), item.status);
        const categoryTag =
          item.category === "test"
            ? this.theme.fg("dim", " [test]")
            : item.category === "generated"
              ? this.theme.fg("dim", " [gen]")
              : "";
        const statsText = item.binary
          ? this.theme.fg("dim", "bin")
          : `${this.theme.fg("toolDiffAdded", `+${item.added}`)} ${this.theme.fg("toolDiffRemoved", `-${item.removed}`)}`;
        const rightWidth = visibleWidth(statsText);
        const prefixText = `${cursor} ${armedMark}${statusBadge} `;
        const prefixWidth = visibleWidth(prefixText);
        const tagWidth = visibleWidth(categoryTag);
        const pathBudget = Math.max(1, box.contentWidth - prefixWidth - rightWidth - tagWidth - 2);
        const pathLabel = truncateToWidth(fileDisplayPath(item), pathBudget, "…");
        const styledPath = isSelected ? this.theme.bold(pathLabel) : this.theme.fg("text", pathLabel);
        const left = `${prefixText}${styledPath}${categoryTag}`;
        const gap = Math.max(1, box.contentWidth - visibleWidth(left) - rightWidth);
        lines.push(box.frame(`${left}${" ".repeat(gap)}${statsText}`));
      }

      if (rows.length > listCapacity) {
        const indicator = `Showing ${this.listScrollOffset + 1}-${Math.min(rows.length, this.listScrollOffset + listCapacity)} of ${rows.length}`;
        lines.push(box.frame(this.theme.fg("dim", indicator)));
      }
    }

    if (hasTruncatedBanner) {
      lines.push(
        box.frame(this.theme.fg("warning", `+${this.snapshot.truncatedFiles} more changed files omitted (500-file cap)`)),
      );
    }

    if (hasPreview && selectedFile) {
      lines.push(box.divider());
      const content = this.getFileContent(selectedFile);
      if (!content) {
        lines.push(box.frame(this.theme.fg("dim", "Loading preview…")));
      } else if (content.hunks.length === 0) {
        lines.push(box.frame(this.theme.fg("dim", sanitizeInlineText(content.emptyReason ?? "No textual diff"))));
      } else {
        const formatted = formatHunksForDisplay(content.hunks).slice(0, 5);
        let maxNumDigits = 2;
        for (const row of formatted) {
          if (row.oldNum.length > maxNumDigits) maxNumDigits = row.oldNum.length;
          if (row.newNum.length > maxNumDigits) maxNumDigits = row.newNum.length;
        }
        for (const row of formatted) {
          lines.push(box.frame(this.renderHunkLine(row, box.contentWidth, maxNumDigits)));
        }
      }
    }

    if (this.statusNotice) {
      lines.push(box.frame(this.theme.fg("warning", sanitizeInlineText(this.statusNotice))));
    }

    appendShortcutFooter(lines, this.theme, box, shortcutRows);
    lines.push(box.bottomBorder());
    return lines;
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    const safeWidth = Math.max(4, width);
    const rendered = this.view === "detail" ? this.renderDetailView(safeWidth) : this.renderListView(safeWidth);
    this.cachedWidth = width;
    this.cachedLines = rendered;
    return rendered;
  }
}
