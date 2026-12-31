import { CURSOR_MARKER, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { HINT_TEXT, MIN_COLUMNS } from "./config.ts";
import type { EditorLike, GhostRenderOptions, SuggestionController } from "./types.ts";

const SGR_DIM_START = "\x1b[2m";
const SGR_DIM_END = "\x1b[22m";
const FAKE_CURSOR_SPACE_RE = /^((?:\x1b\[[0-9;]*m|\x1b_pi:fc\x07)*) ((?:\x1b\[[0-9;]*m|\x1b_pi:\/fc\x07)*)/;
const decoratedEditors = new WeakSet<object>();

function isKittyKeyRelease(data: string): boolean {
  return /^\x1b\[[0-9:;]*:3[A-Za-z~]$/.test(data);
}

export function isBracketedPaste(data: string): boolean {
  return data.includes("\x1b[200~");
}

/**
 * Format the ghost suggestion and optional `[Tab]` hint to fit `availableWidth`.
 * Drops the `[Tab]` hint before truncating the suggestion with an ellipsis.
 */
export function fitGhostText(suggestion: string, availableWidth: number, hintText = HINT_TEXT): string {
  if (!suggestion || availableWidth <= 0) return "";
  const full = `${suggestion}${hintText}`;
  if (visibleWidth(full) <= availableWidth) return full;
  if (visibleWidth(suggestion) <= availableWidth) return suggestion;
  return truncateToWidth(suggestion, availableWidth, "…");
}

/**
 * Inject SGR dim ghost text into an empty focused Editor line immediately after
 * Pi's `CURSOR_MARKER` and fake cursor space, preserving exact visible width.
 */
export function injectGhostIntoLine(
  line: string,
  width: number,
  suggestion: string,
  options: GhostRenderOptions = {},
): string {
  const minColumns = options.minColumns ?? MIN_COLUMNS;
  const hintText = options.hintText ?? HINT_TEXT;
  if (!suggestion || width < minColumns) return line;

  const markerIdx = line.indexOf(CURSOR_MARKER);
  if (markerIdx < 0) return line;

  const afterMarkerStart = markerIdx + CURSOR_MARKER.length;
  const afterMarker = line.slice(afterMarkerStart);
  const cursorMatch = FAKE_CURSOR_SPACE_RE.exec(afterMarker);
  if (!cursorMatch) return line;

  const prefixEnd = afterMarkerStart + cursorMatch[0].length;
  const prefix = line.slice(0, prefixEnd);
  const trailing = line.slice(prefixEnd);

  // Only overwrite trailing plain spaces (leaving right padding intact).
  if (!/^ +$/.test(trailing)) return line;

  // Reserve at least 1 trailing space as right padding when Editor adds paddingX.
  const rightPadding = Math.min(1, trailing.length);
  const available = trailing.length - rightPadding;
  if (available <= 0) return line;

  const fitted = fitGhostText(suggestion, available, hintText);
  if (!fitted) return line;

  const fittedWidth = visibleWidth(fitted);
  const leftover = " ".repeat(Math.max(0, trailing.length - fittedWidth));
  const rendered = options.styleText ? options.styleText(fitted) : fitted;
  const styled = rendered.includes(SGR_DIM_START)
    ? rendered
    : `${SGR_DIM_START}${rendered}${SGR_DIM_END}`;
  return `${prefix}${styled}${leftover}`;
}

/**
 * Apply ghost text injection to rendered Editor lines (only the single empty input line).
 */
export function applyGhostToRenderedLines(
  lines: string[],
  width: number,
  suggestion: string,
  options: GhostRenderOptions = {},
): string[] {
  if (!suggestion || width < (options.minColumns ?? MIN_COLUMNS) || lines.length < 3) {
    return lines;
  }

  let updated = false;
  const out = lines.map((line) => {
    if (updated) return line;
    const next = injectGhostIntoLine(line, width, suggestion, options);
    if (next !== line) updated = true;
    return next;
  });
  return out;
}

/**
 * Decorate a real `Editor` / `GlowEditor` instance in place by wrapping only
 * `handleInput` and `render`. Preserves all `Editor`, `CustomEditor`, `GlowEditor`,
 * and `pi-vimify` internals on the instance.
 */
export function decorateEditorInPlace(editor: EditorLike, controller: SuggestionController): boolean {
  if (!editor || typeof editor !== "object" || decoratedEditors.has(editor)) {
    return false;
  }
  decoratedEditors.add(editor);

  const originalHandleInput = editor.handleInput.bind(editor);
  const originalRender = editor.render.bind(editor);

  editor.handleInput = (data: string) => {
    if (isKittyKeyRelease(data)) {
      originalHandleInput(data);
      return;
    }

    const showingAutocomplete = editor.isShowingAutocomplete?.() === true;
    const ghost = controller.getDisplayedGhost();
    const empty = !editor.getText();

    // Yield immediately to built-in autocomplete (/, @) and non-empty drafts (incl. ! shell mode).
    if (ghost && empty && !showingAutocomplete && !isBracketedPaste(data)) {
      const isTab = matchesKey(data, "tab") || data === "\t";
      const isRight = matchesKey(data, "right");
      if (isTab || isRight) {
        if (typeof editor.insertTextAtCursor === "function") {
          editor.insertTextAtCursor(ghost);
        } else {
          editor.setText(ghost);
        }
        controller.onAccepted(ghost);
        return;
      }
    }

    controller.onBeforeInput(editor, data);
    originalHandleInput(data);
    controller.onAfterInput(editor, data);
  };

  editor.render = (width: number) => {
    const lines = originalRender(width);
    if (
      !editor.focused ||
      editor.getText() ||
      editor.isShowingAutocomplete?.() === true
    ) {
      return lines;
    }
    const ghost = controller.getDisplayedGhost();
    if (!ghost) return lines;
    const styleText = controller.styleGhost ? (text: string) => controller.styleGhost!(text) : undefined;
    return applyGhostToRenderedLines(lines, width, ghost, styleText ? { styleText } : undefined);
  };

  return true;
}
