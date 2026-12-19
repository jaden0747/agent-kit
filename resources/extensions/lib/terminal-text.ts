import { stripVTControlCharacters } from "node:util";

export interface ShortcutHint {
  key: string;
  label: string;
}

/**
 * Strip terminal escape sequences and unsafe control characters while preserving newlines.
 */
export function sanitizeMultilineText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

/**
 * Strip terminal escape sequences and collapse whitespace into a single safe inline string.
 */
export function sanitizeInlineText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function previewLines(text: string, maxLines: number): { lines: string[]; remaining: number } {
  const cleaned = sanitizeMultilineText(text);
  const all = cleaned.split("\n");
  if (maxLines <= 0) return { lines: [], remaining: all.length };
  if (all.length <= maxLines) return { lines: all, remaining: 0 };
  return {
    lines: all.slice(0, maxLines),
    remaining: all.length - maxLines,
  };
}

export function layoutShortcutRows(
  hints: readonly ShortcutHint[],
  maxWidth: number,
  measure: (text: string) => number = (text) => text.length,
  separator = " · ",
): ShortcutHint[][] {
  if (hints.length === 0) return [];
  const sepWidth = measure(separator);
  const rows: ShortcutHint[][] = [];
  let current: ShortcutHint[] = [];
  let currentWidth = 0;

  for (const hint of hints) {
    const itemWidth = measure(`${hint.key} ${hint.label}`);
    const nextWidth = current.length === 0 ? itemWidth : currentWidth + sepWidth + itemWidth;
    if (current.length > 0 && nextWidth > maxWidth) {
      rows.push(current);
      current = [hint];
      currentWidth = itemWidth;
    } else {
      current.push(hint);
      currentWidth = nextWidth;
    }
  }

  if (current.length > 0) rows.push(current);
  return rows;
}
