const ALERT_BADGES = new Map([
  ["NOTE", "**ℹ NOTE**"],
  ["TIP", "**✦ TIP**"],
  ["IMPORTANT", "**◆ IMPORTANT**"],
  ["WARNING", "**▲ WARNING**"],
  ["CAUTION", "**✖ CAUTION**"],
]);

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ALERT_RE = /^([ \t]*>[ \t]*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(.*)$/i;
const TASK_UNCHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[ \]([ \t]+)/;
const TASK_CHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[[xX]\]([ \t]+)/;

export function transformAssistantMarkdown(markdown: string): string {
  if (!markdown) return markdown;

  const lines = markdown.split("\n");
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;
  let changed = false;

  const out = lines.map((line) => {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const fenceChar = marker[0]!;
      if (!activeFenceChar) {
        activeFenceChar = fenceChar;
        activeFenceLen = marker.length;
      } else if (
        fenceChar === activeFenceChar &&
        marker.length >= activeFenceLen &&
        line.trim().length === marker.length
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      return line;
    }

    if (activeFenceChar) {
      return line;
    }

    const alertMatch = line.match(ALERT_RE);
    if (alertMatch) {
      const prefix = alertMatch[1]!;
      const kind = alertMatch[2]!.toUpperCase();
      const rest = alertMatch[3]!.trim();
      const badge = ALERT_BADGES.get(kind) ?? `**${kind}**`;
      changed = true;
      return rest ? `${prefix}${badge} — ${rest}` : `${prefix}${badge}`;
    }

    const uncheckedMatch = line.match(TASK_UNCHECKED_RE);
    if (uncheckedMatch) {
      changed = true;
      return `${uncheckedMatch[1]}☐${uncheckedMatch[2]}${line.slice(uncheckedMatch[0].length)}`;
    }

    const checkedMatch = line.match(TASK_CHECKED_RE);
    if (checkedMatch) {
      changed = true;
      return `${checkedMatch[1]}☑${checkedMatch[2]}${line.slice(checkedMatch[0].length)}`;
    }

    return line;
  });

  return changed ? out.join("\n") : markdown;
}
