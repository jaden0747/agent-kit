/**
 * Arm-to-ask helpers: format a file's unified diff hunks into a compact,
 * budget-capped context block attached once to the user's next prompt.
 *
 * Adapted from Claude Code's mods/diff ask helpers.
 */

import { sanitizeInlineText } from "../terminal-text.ts";

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

export interface ArmedAsk {
  path: string;
  repoRoot: string;
  baseLabel: string;
  text: string;
  lineCount: number;
  truncated: boolean;
}

export const MAX_ASK_LINES = 250;
export const MAX_ASK_CHARS = 24_000;
export const MAX_ASK_LINE_CHARS = 2_000;
export const ASK_CUT_NOTE = "[diff truncated to fit prompt budget]";
const LINE_CUT_SUFFIX = "… [line truncated]";

// Invisible/control characters or angle brackets that could disrupt prompt framing.
const UNSAFE_PATH_CHARS = /[\x00-\x1f\x7f-\x9f<>]/;

/**
 * Return a model-safe label for a file path. Falls back to "a file" when the
 * path contains control characters or angle brackets.
 */
export function sanitizePathForModel(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || UNSAFE_PATH_CHARS.test(trimmed)) return "a file";
  return trimmed;
}

/**
 * Format and sanitize the scope parenthetical for armed diff prompts without
 * producing double-"vs" or awkward turn labels.
 */
export function formatAskScope(baseLabel: string): string {
  const clean = sanitizeInlineText(baseLabel).replace(/[<>]/g, "").trim();
  if (!clean) return "vs HEAD";
  if (/\bvs\b/i.test(clean) || /^unborn HEAD$/i.test(clean)) return clean;
  if (/^turn\s+#?\d+/i.test(clean)) return `from ${clean}`;
  return `vs ${clean}`;
}

/**
 * Choose a backtick fence strictly longer than any contiguous backtick run
 * appearing inside the body so embedded Markdown code fences cannot break out.
 */
function fenceForBody(body: string): string {
  let maxRun = 2;
  const matches = body.matchAll(/`+/g);
  for (const match of matches) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

function capLineLength(line: string, maxLineChars: number): { line: string; clipped: boolean } {
  if (line.length <= maxLineChars) return { line, clipped: false };
  const keep = Math.max(1, maxLineChars - LINE_CUT_SUFFIX.length);
  return { line: `${line.slice(0, keep)}${LINE_CUT_SUFFIX}`, clipped: true };
}

/**
 * Format hunks into a compact armed-ask payload capped at maxLines lines and
 * maxLineChars per individual line.
 */
export function buildArmedAsk(
  filePath: string,
  repoRoot: string,
  hunks: readonly DiffHunk[],
  options: { baseLabel?: string; maxLines?: number; maxLineChars?: number } = {},
): ArmedAsk {
  const baseLabel = options.baseLabel ?? "HEAD";
  const maxLines = Math.max(1, options.maxLines ?? MAX_ASK_LINES);
  const maxLineChars = Math.max(LINE_CUT_SUFFIX.length + 1, options.maxLineChars ?? MAX_ASK_LINE_CHARS);

  const rawLines = hunks.flatMap((hunk) => [
    hunk.header || `@@ -${hunk.oldStart} +${hunk.newStart} @@`,
    ...hunk.lines,
  ]);

  let truncated = rawLines.length > maxLines;
  const sliced = truncated ? rawLines.slice(0, maxLines) : rawLines;
  const kept = sliced.map((raw) => {
    const capped = capLineLength(raw, maxLineChars);
    if (capped.clipped) truncated = true;
    return capped.line;
  });

  const told = sanitizePathForModel(filePath);
  const scope = formatAskScope(baseLabel);
  const body = kept.length > 0 ? kept.join("\n") : "(no textual hunks)";
  const suffix = truncated ? `\n${ASK_CUT_NOTE}` : "";
  const fullBody = `${body}${suffix}`;
  const fence = fenceForBody(fullBody);

  const text =
    `The user attached the diff of ${told} (${scope}) from /diff to this prompt:\n` +
    `${fence}diff\n` +
    `${fullBody}\n` +
    fence;

  return {
    path: filePath,
    repoRoot,
    baseLabel,
    text,
    lineCount: kept.length,
    truncated,
  };
}

/**
 * Fit an armed ask's text inside a character budget on line boundaries.
 * Returns undefined if not even the header, opening fence, and one actual
 * non-header diff line fit.
 */
export function fittedAskTextOf(text: string, room = MAX_ASK_CHARS): string | undefined {
  if (room <= 0) return undefined;
  if (text.length <= room) return text;

  const lines = text.split("\n");
  const fenceMatch = (lines[1] ?? "").match(/^(`+)/);
  const fence = fenceMatch ? fenceMatch[1] : "```";
  const cutFooter = `\n${ASK_CUT_NOTE}\n${fence}`;

  const kept: string[] = [];
  let used = cutFooter.length;

  for (const line of lines) {
    const cost = kept.length === 0 ? line.length : line.length + 1;
    if (used + cost > room) break;
    kept.push(line);
    used += cost;
  }

  // Must keep intro header, opening fence, and at least one actual diff body line
  // (not merely a bare `@@ ... @@` hunk header with zero diff lines).
  const bodyLines = kept.slice(2);
  const hasRealContent = bodyLines.some((line) => line.length > 0 && !line.startsWith("@@"));
  if (!hasRealContent) return undefined;

  return `${kept.join("\n")}${cutFooter}`;
}
