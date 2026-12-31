import { sanitizeInlineText } from "../terminal-text.ts";

const FENCE_RE = /```|~~~/;

/**
 * Sanitize a raw suggestion from the model for safe single-line terminal display.
 * Drops empty/whitespace output and markdown code fences.
 */
export function filterSuggestion(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (FENCE_RE.test(trimmed)) return undefined;

  const cleaned = sanitizeInlineText(trimmed);
  if (!cleaned) return undefined;
  return cleaned;
}
