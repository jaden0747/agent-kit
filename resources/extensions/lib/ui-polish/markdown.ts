const ALERT_BADGES = new Map([
  ["NOTE", "**ℹ NOTE**"],
  ["INFO", "**ℹ INFO**"],
  ["TIP", "**✦ TIP**"],
  ["SUCCESS", "**✓ SUCCESS**"],
  ["IMPORTANT", "**◆ IMPORTANT**"],
  ["WARNING", "**▲ WARNING**"],
  ["CAUTION", "**✖ CAUTION**"],
  ["DANGER", "**✖ DANGER**"],
]);

const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const ALERT_RE = /^([ \t]*>[ \t]*)\[!(NOTE|INFO|TIP|SUCCESS|IMPORTANT|WARNING|CAUTION|DANGER)\][ \t]*(.*)$/i;
const TASK_UNCHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[ \]([ \t]+)/;
const TASK_CHECKED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[[xX]\]([ \t]+)/;
const TASK_ACTIVE_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[>\]([ \t]+)/;
const TASK_SKIPPED_RE = /^([ \t]*(?:[-*+]|\d+\.)[ \t]+)\[-\]([ \t]+)/;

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

    const activeMatch = line.match(TASK_ACTIVE_RE);
    if (activeMatch) {
      changed = true;
      return `${activeMatch[1]}▸${activeMatch[2]}${line.slice(activeMatch[0].length)}`;
    }

    const skippedMatch = line.match(TASK_SKIPPED_RE);
    if (skippedMatch) {
      changed = true;
      return `${skippedMatch[1]}⊘${skippedMatch[2]}${line.slice(skippedMatch[0].length)}`;
    }

    return line;
  });

  return changed ? out.join("\n") : markdown;
}
