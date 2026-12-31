import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  type Focusable,
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { sanitizeInlineText } from "./lib/terminal-text.ts";
import {
  SUGGESTION_MODEL_ROLE,
  applyProfiles,
  loadProfiles,
  previewProfiles,
  roleEfforts,
  withRoleEffort,
  withRoleModel,
  withSuggestionModel,
  type NativeRole,
  type ProfileModelSlot,
} from "./lib/subagent-profiles.ts";
import { PROMPT_SUGGEST_CONFIG_CHANGED_EVENT } from "./lib/prompt-suggest/config.ts";

type ProfileState = ReturnType<typeof loadProfiles>;
type ProfileRow = ReturnType<typeof previewProfiles>[number];
type ProfileRoleId = NativeRole | typeof SUGGESTION_MODEL_ROLE;
type ThinkingColorLevel = Parameters<Theme["getThinkingBorderColor"]>[0];
type DashboardMode = "dashboard" | "picker";

interface ProfileDisplayRow {
  role: ProfileRoleId;
  model: string;
  thinking: string;
  rawModel: string | undefined;
  rawThinking: string | undefined;
  previewThinking: string;
  clamped: boolean;
}

type ParsedProfileArgs =
  | { kind: "open" }
  | { kind: "show" }
  | { kind: "invalid"; message: string };

type ApplyResult = { count: number; suggestionModelChanged: boolean; suggestionModel: string | undefined } | undefined;

type PickerCandidate =
  | { kind: "inherit"; ref: typeof INHERIT_VALUE }
  | { kind: "off"; ref: "" }
  | { kind: "model"; slot: ProfileModelSlot; ref: string };

const INHERIT_VALUE = "inherit";
const DEFAULT_LABEL = "Default";
const THINKING_LEVEL_SET = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const USAGE = "Usage: /profile [status]";

function isInherit(value: string): boolean {
  return value.trim().toLowerCase() === INHERIT_VALUE;
}

function isDefault(value: string): boolean {
  return value.trim().toLowerCase() === DEFAULT_LABEL.toLowerCase();
}

function normalizeThinkingLevel(value: string): ThinkingColorLevel {
  const lower = value.trim().toLowerCase();
  if (!lower || lower === "false" || lower === "none") return "off";
  if (THINKING_LEVEL_SET.has(lower)) return lower as ThinkingColorLevel;
  if (lower.includes("xhigh")) return "xhigh";
  if (lower.includes("max")) return "max";
  if (lower.includes("high")) return "high";
  if (lower.includes("med")) return "medium";
  if (lower.includes("low")) return "low";
  if (lower.includes("min")) return "minimal";
  return "off";
}

function resolveThinkingColorLevel(thinking: string, parentThinking: string): ThinkingColorLevel {
  if (isDefault(thinking)) return "off";
  if (isInherit(thinking)) {
    return parentThinking ? normalizeThinkingLevel(parentThinking) : "off";
  }
  return normalizeThinkingLevel(thinking);
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeInlineText(raw) || "Unknown error";
}

function parseProfileArgs(raw: string): ParsedProfileArgs {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return { kind: "open" };
  if (trimmed === "status" || trimmed === "show") return { kind: "show" };
  return { kind: "invalid", message: `Invalid argument "${sanitizeInlineText(trimmed)}". ${USAGE}` };
}

function getCompletions(argumentPrefix: string): AutocompleteItem[] | null {
  const trimmed = argumentPrefix.trim().toLowerCase();
  const hasTrailingSpace = /\s$/.test(argumentPrefix);
  const parts = trimmed ? trimmed.split(/\s+/) : [];

  if (parts.length > 1 || (parts.length === 1 && hasTrailingSpace)) return null;

  const query = parts[0] ?? "";
  const items: AutocompleteItem[] = [
    { value: "status", label: "status", description: "Show current subagent model and effort settings" },
  ];
  const matches = items.filter((item) => item.value.startsWith(query));
  return matches.length > 0 ? matches : null;
}

function buildDisplayRows(state: ProfileState, preview: readonly ProfileRow[]): ProfileDisplayRow[] {
  const rows: ProfileDisplayRow[] = preview.map((row) => {
    const rawModel = state.roleModels[row.role];
    const rawThinking = state.efforts[row.role];
    const model = rawModel !== undefined ? row.model : DEFAULT_LABEL;
    const thinking = rawThinking !== undefined ? row.thinking : DEFAULT_LABEL;
    const clamped = rawThinking !== undefined && rawThinking !== INHERIT_VALUE && rawThinking !== row.thinking;
    return {
      role: row.role,
      model,
      thinking,
      rawModel,
      rawThinking,
      previewThinking: row.thinking,
      clamped,
    };
  });
  rows.push({
    role: SUGGESTION_MODEL_ROLE,
    model: state.suggestionModel ?? "off",
    thinking: "off",
    rawModel: state.suggestionModel,
    rawThinking: "off",
    previewThinking: "off",
    clamped: false,
  });
  return rows;
}

function formatSummaryValue(value: string, resolved: string): string {
  const clean = sanitizeInlineText(value);
  if (isInherit(clean) && resolved) {
    return `${INHERIT_VALUE} (${resolved})`;
  }
  return clean;
}

function summarizeProfile(rows: readonly ProfileDisplayRow[], parentModel = "", parentThinking = ""): string {
  if (rows.length === 0) return "No subagent roles configured.";
  const resolvedModel = sanitizeInlineText(parentModel);
  const resolvedThinking = sanitizeInlineText(parentThinking);
  return rows
    .map(
      (row) =>
        `${sanitizeInlineText(row.role)}: ${formatSummaryValue(row.model, resolvedModel)} (${formatSummaryValue(row.thinking, resolvedThinking)})`,
    )
    .join(", ");
}

function renderBoxEdge(
  left: string,
  right: string,
  title: string,
  badge: string,
  contentWidth: number,
  border: (text: string) => string,
): string {
  const titleText = title ? ` ${title} ` : "";
  const badgeText = badge ? ` ${badge} ` : "";
  const titleWidth = visibleWidth(titleText);
  const badgeWidth = visibleWidth(badgeText);
  const totalInner = contentWidth + 2;

  if (titleWidth + badgeWidth + 2 <= totalInner) {
    const fill = Math.max(0, totalInner - titleWidth - badgeWidth - 2);
    return `${border(`${left}─`)}${titleText}${border("─".repeat(fill))}${badgeText}${border(`─${right}`)}`;
  }
  const clippedTitle = truncateToWidth(titleText, Math.max(0, totalInner - 1), "…");
  const fill = Math.max(0, totalInner - visibleWidth(clippedTitle));
  return `${border(left)}${clippedTitle}${border("─".repeat(fill) + right)}`;
}

function renderFramedLine(content: string, contentWidth: number, side: string): string {
  const body = visibleWidth(content) > contentWidth ? truncateToWidth(content, contentWidth, "…") : content;
  const pad = Math.max(0, contentWidth - visibleWidth(body));
  return `${side} ${body}${" ".repeat(pad)} ${side}`;
}

function highlightRow(content: string, contentWidth: number, theme: Theme): string {
  const body = visibleWidth(content) > contentWidth ? truncateToWidth(content, contentWidth, "…") : content;
  const pad = Math.max(0, contentWidth - visibleWidth(body));
  return theme.bg("selectedBg", `${body}${" ".repeat(pad)}`);
}

function sameRoleMap(
  a: Readonly<Record<string, string | undefined>>,
  b: Readonly<Record<string, string | undefined>>,
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function sameRawDraftState(draft: ProfileState, saved: ProfileState): boolean {
  return (
    sameRoleMap(draft.roleModels, saved.savedRoleModels) &&
    sameRoleMap(draft.efforts, saved.savedEfforts) &&
    draft.suggestionModel === saved.savedSuggestionModel
  );
}

function scoreTokenMatch(token: string, ref: string, provider: string, id: string): number | null {
  if (ref === token || id === token || provider === token) return 0;
  if (id.startsWith(token)) return 8;
  if (provider.startsWith(token)) return 10;
  if (ref.startsWith(token)) return 12;

  const isBoundary = (text: string, idx: number) => idx === 0 || /[/\-_.:]/.test(text[idx - 1] ?? "");

  const idIdx = id.indexOf(token);
  if (idIdx !== -1) {
    return (isBoundary(id, idIdx) ? 18 : 26) + idIdx * 0.01;
  }

  const refIdx = ref.indexOf(token);
  if (refIdx !== -1) {
    return (isBoundary(ref, refIdx) ? 22 : 30) + refIdx * 0.01;
  }

  // Ordered subsequence (fuzzy) fallback against full provider/model ref.
  let pos = 0;
  let gaps = 0;
  let prev = -1;
  for (let i = 0; i < token.length; i++) {
    const found = ref.indexOf(token[i], pos);
    if (found === -1) return null;
    if (prev !== -1) gaps += found - prev - 1;
    prev = found;
    pos = found + 1;
  }
  return 50 + gaps;
}

function filterModels(models: readonly ProfileModelSlot[], query: string): ProfileModelSlot[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...models];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const ranked: Array<{ model: ProfileModelSlot; score: number }> = [];

  for (const model of models) {
    const ref = model.ref.toLowerCase();
    const provider = model.provider.toLowerCase();
    const id = model.id.toLowerCase();
    let total = 0;
    let matched = true;
    for (const token of tokens) {
      const score = scoreTokenMatch(token, ref, provider, id);
      if (score === null) {
        matched = false;
        break;
      }
      total += score;
    }
    if (matched) ranked.push({ model, score: total });
  }

  ranked.sort((a, b) => a.score - b.score || a.model.ref.localeCompare(b.model.ref));
  return ranked.map((entry) => entry.model);
}

function matchesInheritTokens(tokens: readonly string[]): boolean {
  return tokens.length > 0 && tokens.every((token) => INHERIT_VALUE.startsWith(token) || "parent".startsWith(token));
}

function matchesOffTokens(tokens: readonly string[]): boolean {
  return (
    tokens.length > 0 &&
    tokens.every((token) => "off".startsWith(token) || "none".startsWith(token) || "disable".startsWith(token))
  );
}

function filterPickerCandidates(
  models: readonly ProfileModelSlot[],
  query: string,
  suggestionMode = false,
): PickerCandidate[] {
  const topOption: PickerCandidate = suggestionMode
    ? { kind: "off", ref: "" }
    : { kind: "inherit", ref: INHERIT_VALUE };
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [topOption, ...models.map((slot) => ({ kind: "model" as const, slot, ref: slot.ref }))];
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const matchedModels: PickerCandidate[] = filterModels(models, query).map((slot) => ({
    kind: "model",
    slot,
    ref: slot.ref,
  }));
  const includeTop = suggestionMode ? matchesOffTokens(tokens) : matchesInheritTokens(tokens);
  return includeTop ? [topOption, ...matchedModels] : matchedModels;
}

function isKittyKeyRelease(data: string): boolean {
  return /^\x1b\[[0-9:;]*:3[A-Za-z~]$/.test(data);
}

function computeScrollWindow(
  total: number,
  selected: number,
  capacity: number,
  currentScroll: number,
): { start: number; end: number } {
  if (total <= 0 || capacity <= 0) return { start: 0, end: 0 };
  const clampedSelected = Math.max(0, Math.min(total - 1, selected));
  const maxStart = Math.max(0, total - capacity);
  let start = Math.max(0, Math.min(maxStart, currentScroll));
  if (clampedSelected < start) start = clampedSelected;
  else if (clampedSelected >= start + capacity) start = clampedSelected - capacity + 1;
  start = Math.max(0, Math.min(maxStart, start));
  return { start, end: Math.min(total, start + capacity) };
}

function renderModelRef(
  model: ProfileModelSlot,
  maxWidth: number,
  selected: boolean,
  theme: Theme,
): string {
  if (maxWidth <= 0) return "";
  const provider = sanitizeInlineText(model.provider);
  const id = sanitizeInlineText(model.id);
  const fullRef = sanitizeInlineText(model.ref);
  const styleId = (text: string) => (selected ? theme.bold(theme.fg("accent", text)) : theme.fg("text", text));
  const styleProvider = (text: string) => theme.fg(selected ? "muted" : "dim", text);

  if (visibleWidth(fullRef) <= maxWidth && fullRef === `${provider}/${id}`) {
    return `${styleProvider(`${provider}/`)}${styleId(id)}`;
  }

  const clipped = truncateToWidth(fullRef, maxWidth, "…");
  const slash = clipped.indexOf("/");
  if (slash > 0 && slash < clipped.length - 1) {
    return `${styleProvider(clipped.slice(0, slash + 1))}${styleId(clipped.slice(slash + 1))}`;
  }
  return styleId(clipped);
}

function renderInheritOption(
  parentModel: string,
  maxWidth: number,
  selected: boolean,
  theme: Theme,
): string {
  if (maxWidth <= 0) return "";
  const label = "Inherit";
  const styleLabel = (text: string) => (selected ? theme.bold(theme.fg("accent", text)) : theme.fg("text", text));
  const resolved = sanitizeInlineText(parentModel);
  if (!resolved) {
    return styleLabel(truncateToWidth(label, maxWidth, "…"));
  }

  const labelWidth = visibleWidth(label);
  const fullSuffix = ` (${resolved})`;
  if (labelWidth + visibleWidth(fullSuffix) <= maxWidth) {
    return `${styleLabel(label)}${theme.fg("muted", fullSuffix)}`;
  }

  const slash = resolved.indexOf("/");
  if (slash > 0 && slash < resolved.length - 1) {
    const shortSuffix = ` (${resolved.slice(slash + 1)})`;
    if (labelWidth + visibleWidth(shortSuffix) <= maxWidth) {
      return `${styleLabel(label)}${theme.fg("muted", shortSuffix)}`;
    }
  }

  if (maxWidth >= labelWidth + 4) {
    const baseSuffix = slash > 0 && slash < resolved.length - 1 ? ` (${resolved.slice(slash + 1)})` : fullSuffix;
    const clipped = truncateToWidth(baseSuffix, maxWidth - labelWidth, "…");
    return `${styleLabel(label)}${theme.fg("muted", clipped)}`;
  }

  return styleLabel(truncateToWidth(label, maxWidth, "…"));
}

function renderOffOption(maxWidth: number, selected: boolean, theme: Theme): string {
  if (maxWidth <= 0) return "";
  const label = "Off (disable)";
  const clipped = truncateToWidth(label, maxWidth, "…");
  return selected ? theme.bold(theme.fg("accent", clipped)) : theme.fg("text", clipped);
}

function footerLine(
  theme: Theme,
  contentWidth: number,
  mode: DashboardMode,
  options: { dirty: boolean; applying: boolean; hasQuery?: boolean },
): string {
  if (options.applying) {
    return theme.fg("warning", "Applying changes…");
  }
  const sep = theme.fg("dim", " · ");
  const fmt = (hints: readonly [string, string][]) =>
    hints.map(([key, label]) => `${theme.fg("accent", key)} ${theme.fg("dim", label)}`).join(sep);

  let tiers: [string, string][][];
  if (mode === "picker") {
    tiers = [
      [
        ["type", "filter"],
        ["↑↓", "select"],
        ["Enter", "choose"],
        ...(options.hasQuery ? [["ctrl+u", "clear"] as [string, string]] : []),
        ["Esc", "back"],
      ],
      [
        ["type", "filter"],
        ["↑↓", "select"],
        ["↵", "choose"],
        ["Esc", "back"],
      ],
      [
        ["↑↓", "select"],
        ["↵", "choose"],
        ["Esc", "back"],
      ],
    ];
  } else {
    tiers = [
      [
        ["↑↓", "role"],
        ["←→", "effort"],
        ["m", "model"],
        ...(options.dirty ? [["r", "reset"] as [string, string]] : []),
        ["Enter", "save"],
        ["Esc", "cancel"],
      ],
      [
        ["↑↓", "role"],
        ["←→", "effort"],
        ["m", "model"],
        ...(options.dirty ? [["r", "reset"] as [string, string]] : []),
        ["↵", "save"],
        ["Esc", "cancel"],
      ],
      [
        ["↑↓←→", "edit"],
        ["m", "model"],
        ["↵", "save"],
        ["Esc", "cancel"],
      ],
      [
        ["m", "model"],
        ["↵", "save"],
        ["Esc", "cancel"],
      ],
    ];
  }

  for (const tier of tiers) {
    const line = fmt(tier);
    if (visibleWidth(line) <= contentWidth) return line;
  }
  return truncateToWidth(fmt(tiers[tiers.length - 1]), contentWidth, "…");
}

interface RoleRowsOptions {
  rows: readonly ProfileDisplayRow[];
  baselineRows: readonly ProfileDisplayRow[];
  parentModel: string;
  parentThinking: string;
  contentWidth: number;
  maxRows: number;
  theme: Theme;
  showHeader: boolean;
  showChanges: boolean;
  interactive: boolean;
  selectedRoleIndex: number;
  currentScroll: number;
  getSupportedEfforts?: (role: string) => readonly string[];
}

function renderRoleModelCell(
  model: string,
  parentModel: string,
  maxWidth: number,
  isSelected: boolean,
  changed: boolean,
  theme: Theme,
): string {
  const padEnd = (text: string, width: number) => {
    const clipped = truncateToWidth(text, width, "…");
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  };
  const labelColor = isSelected || changed ? "text" : "muted";
  if (!isInherit(model) || !parentModel) {
    return theme.fg(labelColor, padEnd(model, maxWidth));
  }

  const label = INHERIT_VALUE;
  const labelWidth = visibleWidth(label);
  const fullSuffix = ` (${parentModel})`;
  if (labelWidth + visibleWidth(fullSuffix) <= maxWidth) {
    const pad = " ".repeat(maxWidth - labelWidth - visibleWidth(fullSuffix));
    return `${theme.fg(labelColor, label)}${theme.fg("muted", fullSuffix)}${pad}`;
  }

  const slash = parentModel.indexOf("/");
  if (slash > 0 && slash < parentModel.length - 1) {
    const shortSuffix = ` (${parentModel.slice(slash + 1)})`;
    if (labelWidth + visibleWidth(shortSuffix) <= maxWidth) {
      const pad = " ".repeat(maxWidth - labelWidth - visibleWidth(shortSuffix));
      return `${theme.fg(labelColor, label)}${theme.fg("muted", shortSuffix)}${pad}`;
    }
  }

  if (maxWidth >= labelWidth + 4) {
    const baseSuffix = slash > 0 && slash < parentModel.length - 1 ? ` (${parentModel.slice(slash + 1)})` : fullSuffix;
    const clippedSuffix = truncateToWidth(baseSuffix, maxWidth - labelWidth, "…");
    const pad = " ".repeat(Math.max(0, maxWidth - labelWidth - visibleWidth(clippedSuffix)));
    return `${theme.fg(labelColor, label)}${theme.fg("muted", clippedSuffix)}${pad}`;
  }

  return theme.fg(labelColor, padEnd(label, maxWidth));
}

function renderRoleThinkingText(
  thinking: string,
  parentThinking: string,
  maxWidth: number,
  isSelected: boolean,
  thinkColor: (text: string) => string,
  theme: Theme,
): { styled: string; width: number } {
  if (isDefault(thinking)) {
    const clipped = truncateToWidth(thinking, maxWidth, "…");
    const color = isSelected ? "text" : "muted";
    const styled = isSelected ? theme.bold(theme.fg(color, clipped)) : theme.fg(color, clipped);
    return { styled, width: visibleWidth(clipped) };
  }
  const stylePrimary = (text: string) => (isSelected ? thinkColor(theme.bold(text)) : thinkColor(text));
  if (!isInherit(thinking) || !parentThinking) {
    const clipped = truncateToWidth(thinking, maxWidth, "…");
    return { styled: stylePrimary(clipped), width: visibleWidth(clipped) };
  }

  const label = INHERIT_VALUE;
  const labelWidth = visibleWidth(label);
  const suffix = ` (${parentThinking})`;
  if (labelWidth + visibleWidth(suffix) <= maxWidth) {
    return {
      styled: `${stylePrimary(label)}${theme.fg("muted", suffix)}`,
      width: labelWidth + visibleWidth(suffix),
    };
  }

  if (maxWidth >= labelWidth + 4) {
    const clippedSuffix = truncateToWidth(suffix, maxWidth - labelWidth, "…");
    return {
      styled: `${stylePrimary(label)}${theme.fg("muted", clippedSuffix)}`,
      width: labelWidth + visibleWidth(clippedSuffix),
    };
  }

  const clipped = truncateToWidth(label, maxWidth, "…");
  return { styled: stylePrimary(clipped), width: visibleWidth(clipped) };
}

function renderRoleRows(options: RoleRowsOptions): { lines: string[]; scroll: number; pageSize: number } {
  const {
    rows,
    baselineRows,
    parentModel,
    parentThinking,
    contentWidth,
    maxRows,
    theme,
    showHeader,
    showChanges,
    interactive,
    selectedRoleIndex,
    currentScroll,
    getSupportedEfforts,
  } = options;

  if (maxRows <= 0) return { lines: [], scroll: currentScroll, pageSize: 1 };
  if (rows.length === 0) {
    return { lines: [theme.fg("dim", "No roles configured.")], scroll: 0, pageSize: 1 };
  }

  const cleanParentModel = sanitizeInlineText(parentModel);
  const cleanParentThinking = sanitizeInlineText(parentThinking);

  const sanitized = rows.map((row) => ({
    rawRole: row.role,
    role: sanitizeInlineText(row.role),
    model: sanitizeInlineText(row.model),
    thinking: sanitizeInlineText(row.thinking),
    rawModel: row.rawModel,
    rawThinking: row.rawThinking,
    colorLevel: resolveThinkingColorLevel(row.thinking, cleanParentThinking),
  }));
  const baselineByRole = new Map(
    baselineRows.map((row) => [
      sanitizeInlineText(row.role),
      { rawModel: row.rawModel, rawThinking: row.rawThinking },
    ]),
  );

  const headerRows = showHeader && maxRows >= 2 ? 1 : 0;
  const bodyCapacity = maxRows - headerRows;
  const overflow = sanitized.length > bodyCapacity;
  const showOverflowLine = overflow && bodyCapacity >= 2;
  const visibleCount = showOverflowLine ? Math.max(1, bodyCapacity - 1) : Math.min(sanitized.length, bodyCapacity);

  let start = 0;
  let end = Math.min(sanitized.length, visibleCount);
  if (selectedRoleIndex >= 0) {
    const win = computeScrollWindow(sanitized.length, selectedRoleIndex, visibleCount, currentScroll);
    start = win.start;
    end = win.end;
  } else {
    const maxStart = Math.max(0, sanitized.length - visibleCount);
    start = Math.max(0, Math.min(maxStart, currentScroll));
    end = Math.min(sanitized.length, start + visibleCount);
  }

  const compact = contentWidth < 46;
  const showArrows = interactive && !compact;
  const prefixWidth = interactive ? (compact ? 2 : 3) : showChanges ? 2 : 0;
  const gap = compact ? 1 : 2;

  const roleCol = Math.min(
    compact ? Math.max(4, Math.floor(contentWidth * 0.28)) : 16,
    Math.max(headerRows ? 4 : 1, ...sanitized.map((row) => visibleWidth(row.role))),
  );
  const thinkDisplayWidth = (thinking: string) =>
    isInherit(thinking) && cleanParentThinking
      ? visibleWidth(`${INHERIT_VALUE} (${cleanParentThinking})`)
      : visibleWidth(thinking);
  const baseThinkWidth = Math.max(
    headerRows ? (compact ? 5 : 6) : 1,
    ...sanitized.map((row) => thinkDisplayWidth(row.thinking)),
  );
  const nonCompactThinkCap = showArrows
    ? Math.min(22, Math.max(12, contentWidth - prefixWidth - roleCol - gap * 2 - 14))
    : Math.min(18, Math.max(10, contentWidth - prefixWidth - roleCol - gap * 2 - 14));
  const thinkCol = Math.min(
    compact ? Math.max(4, Math.floor(contentWidth * 0.26)) : nonCompactThinkCap,
    baseThinkWidth + (showArrows ? 4 : 0),
  );
  const modelCol = Math.max(4, contentWidth - prefixWidth - roleCol - thinkCol - gap * 2);

  const padEnd = (text: string, width: number) => {
    const clipped = truncateToWidth(text, width, "…");
    return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  };

  const out: string[] = [];
  if (headerRows) {
    const thinkHeader = showArrows ? `  ${compact ? "Eff" : "Effort"}` : compact ? "Eff" : "Effort";
    const header =
      " ".repeat(prefixWidth) +
      padEnd("Role", roleCol) +
      " ".repeat(gap) +
      padEnd("Model", modelCol) +
      " ".repeat(gap) +
      padEnd(thinkHeader, thinkCol);
    out.push(theme.fg("muted", truncateToWidth(header, contentWidth, "…")));
  }

  for (let i = start; i < end; i++) {
    const row = sanitized[i];
    const isSelected = interactive && i === selectedRoleIndex;
    const prev = baselineByRole.get(row.role);
    const changed = showChanges && (!prev || prev.rawModel !== row.rawModel || prev.rawThinking !== row.rawThinking);
    const thinkColor = theme.getThinkingBorderColor(row.colorLevel);

    let prefix: string;
    if (interactive) {
      const pointer = isSelected ? thinkColor(theme.bold("▸")) : " ";
      const marker = changed ? theme.fg("warning", "•") : " ";
      prefix = compact ? `${pointer}${marker}` : `${pointer}${marker} `;
    } else {
      prefix = showChanges ? (changed ? theme.fg("warning", "• ") : "  ") : "";
    }

    const paddedRole = padEnd(row.role, roleCol);
    const roleCell = isSelected
      ? theme.bold(theme.fg("accent", paddedRole))
      : changed
        ? theme.bold(paddedRole)
        : paddedRole;

    const modelCell = renderRoleModelCell(row.model, cleanParentModel, modelCol, isSelected, changed, theme);

    let thinkCell: string;
    if (showArrows) {
      const innerWidth = Math.max(1, thinkCol - 4);
      const formattedThink = renderRoleThinkingText(
        row.thinking,
        cleanParentThinking,
        innerWidth,
        isSelected,
        thinkColor,
        theme,
      );
      const padAfter = " ".repeat(Math.max(0, innerWidth - formattedThink.width));
      if (isSelected) {
        const supported = getSupportedEfforts ? getSupportedEfforts(row.rawRole) : [];
        const idx = row.rawThinking !== undefined ? supported.indexOf(row.rawThinking) : -1;
        const canAdjust = supported.length > 1 || (supported.length === 1 && idx !== 0);
        if (canAdjust) {
          const canDown = idx >= 0 ? idx > 0 : true;
          const canUp = idx >= 0 ? idx < supported.length - 1 : true;
          const leftArrow = canDown ? thinkColor("‹") : theme.fg("dim", "‹");
          const rightArrow = canUp ? thinkColor("›") : theme.fg("dim", "›");
          thinkCell = `${leftArrow} ${formattedThink.styled} ${rightArrow}${padAfter}`;
        } else {
          thinkCell = `  ${formattedThink.styled}  ${padAfter}`;
        }
      } else {
        thinkCell = `  ${formattedThink.styled}  ${padAfter}`;
      }
    } else {
      const formattedThink = renderRoleThinkingText(
        row.thinking,
        cleanParentThinking,
        thinkCol,
        isSelected,
        thinkColor,
        theme,
      );
      const padAfter = " ".repeat(Math.max(0, thinkCol - formattedThink.width));
      thinkCell = `${formattedThink.styled}${padAfter}`;
    }

    const line = prefix + roleCell + " ".repeat(gap) + modelCell + " ".repeat(gap) + thinkCell;
    out.push(isSelected ? highlightRow(line, contentWidth, theme) : line);
  }

  if (showOverflowLine) {
    let statusText: string;
    if (start > 0 && end < sanitized.length) {
      statusText = `↑ ${start} above · ${start + 1}–${end}/${sanitized.length} · ↓ ${sanitized.length - end} more`;
    } else if (start > 0) {
      statusText = `↑ ${start} above · ${start + 1}–${end}/${sanitized.length}`;
    } else {
      statusText = `… +${sanitized.length - end} more (${start + 1}–${end}/${sanitized.length})`;
    }
    out.push(theme.fg("dim", truncateToWidth(statusText, contentWidth, "…")));
  }

  return { lines: out, scroll: start, pageSize: Math.max(1, visibleCount) };
}

async function openProfileDashboard(ctx: ExtensionCommandContext, state: ProfileState): Promise<ApplyResult> {
  const savedState = state;
  const baselineRows = buildDisplayRows(savedState, previewProfiles(savedState));

  return ctx.ui.custom<ApplyResult>(
    (tui, theme, keybindings, done) => {
      const filterInput = new Input({
        prompt: "> ",
        placeholder: "Type provider or model…",
        placeholderStyle: (text) => theme.fg("dim", text),
      });

      let mode: DashboardMode = "dashboard";
      let draftState: ProfileState = savedState;
      let selectedRole = 0;
      let roleScroll = 0;
      let lastRolePageSize = 8;
      let pickerRole: ProfileRoleId | undefined;
      let pickerIndex = 0;
      let pickerScroll = 0;
      let lastPickerPageSize = 8;
      let applying = false;
      let disposed = false;
      let isFocused = false;
      let errorMessage: string | undefined;

      let cachedState: ProfileState | undefined = savedState;
      let cachedRows: ProfileDisplayRow[] = baselineRows;
      let pickerCacheKey = "";
      let cachedFiltered: PickerCandidate[] = [];

      const isSuggestionPicker = (): boolean => pickerRole === SUGGESTION_MODEL_ROLE;

      const getAvailableModels = (): readonly ProfileModelSlot[] => {
        const list = isSuggestionPicker() ? draftState.availableSuggestionModels : draftState.availableModels;
        return Array.isArray(list) ? list : [];
      };

      const getPreview = (): ProfileDisplayRow[] => {
        if (cachedState !== draftState) {
          cachedState = draftState;
          cachedRows = buildDisplayRows(draftState, previewProfiles(draftState));
        }
        return cachedRows;
      };

      const matchesSavedState = (candidate: ProfileState): boolean => sameRawDraftState(candidate, savedState);

      const getSupportedForRole = (role: string): readonly string[] => {
        if (role === SUGGESTION_MODEL_ROLE) return [];
        try {
          return roleEfforts(draftState, role);
        } catch {
          return [];
        }
      };

      const getFilteredModels = (): PickerCandidate[] => {
        const available = getAvailableModels();
        const query = filterInput.getValue();
        const modeTag = isSuggestionPicker() ? "suggestion" : "role";
        const key = `${modeTag}:${available.length}:${query}`;
        if (key !== pickerCacheKey) {
          pickerCacheKey = key;
          cachedFiltered = filterPickerCandidates(available, query, isSuggestionPicker());
        }
        return cachedFiltered;
      };

      const getPickerCurrentRef = (): string | undefined => {
        if (!pickerRole) return undefined;
        if (pickerRole === SUGGESTION_MODEL_ROLE) return draftState.suggestionModel ?? "";
        return draftState.roleModels[pickerRole];
      };

      const setRoleEffortValue = (role: NativeRole, nextThinking: string): boolean => {
        if (!nextThinking || nextThinking === draftState.efforts[role]) return false;
        try {
          const updated = withRoleEffort(draftState, role, nextThinking);
          draftState = matchesSavedState(updated) ? savedState : updated;
          errorMessage = undefined;
          return true;
        } catch (error) {
          errorMessage = errorText(error);
          return true;
        }
      };

      const adjustSelectedEffort = (delta: number): boolean => {
        const rows = getPreview();
        const row = rows[selectedRole];
        if (!row || row.role === SUGGESTION_MODEL_ROLE) return false;
        let supported: readonly string[];
        try {
          supported = roleEfforts(draftState, row.role);
        } catch (error) {
          errorMessage = errorText(error);
          return true;
        }
        if (supported.length === 0) return false;
        const rawThinking = draftState.efforts[row.role];
        const rawIdx = rawThinking !== undefined ? supported.indexOf(rawThinking) : -1;
        if (supported.length === 1 && rawIdx === 0) return false;
        let nextIdx: number;
        if (rawIdx >= 0) {
          nextIdx = Math.max(0, Math.min(supported.length - 1, rawIdx + delta));
          if (nextIdx === rawIdx) return false;
        } else if (row.clamped) {
          const previewIdx = supported.indexOf(row.previewThinking);
          const baseIdx = previewIdx >= 0 ? previewIdx : 0;
          nextIdx = Math.max(0, Math.min(supported.length - 1, baseIdx + delta));
        } else {
          // Absent raw effort ("Default"): left stages explicit inherit, right enters the first explicit level.
          nextIdx = delta < 0 ? 0 : Math.min(supported.length - 1, 1);
        }
        return setRoleEffortValue(row.role, supported[nextIdx] ?? "");
      };

      const jumpSelectedEffortEdge = (edge: "min" | "max"): boolean => {
        const rows = getPreview();
        const row = rows[selectedRole];
        if (!row || row.role === SUGGESTION_MODEL_ROLE) return false;
        let supported: readonly string[];
        try {
          supported = roleEfforts(draftState, row.role);
        } catch (error) {
          errorMessage = errorText(error);
          return true;
        }
        if (supported.length === 0) return false;
        const target = edge === "min" ? supported[0] : supported[supported.length - 1];
        return setRoleEffortValue(row.role, target ?? "");
      };

      const applyDraftRoleModel = (role: ProfileRoleId, ref: string): boolean => {
        try {
          const updated =
            role === SUGGESTION_MODEL_ROLE
              ? withSuggestionModel(draftState, ref)
              : withRoleModel(draftState, role, ref);
          draftState = matchesSavedState(updated) ? savedState : updated;
          errorMessage = undefined;
          return true;
        } catch (error) {
          errorMessage = errorText(error);
          return false;
        }
      };

      const selectCurrentInPicker = () => {
        const filtered = getFilteredModels();
        const currentRef = getPickerCurrentRef();
        const idx = currentRef !== undefined ? filtered.findIndex((candidate) => candidate.ref === currentRef) : -1;
        pickerIndex = idx >= 0 ? idx : 0;
        pickerScroll = Math.max(0, pickerIndex - 2);
      };

      const openPickerForSelectedRole = () => {
        const rows = getPreview();
        if (rows.length === 0) return;
        if (selectedRole >= rows.length) selectedRole = rows.length - 1;
        if (selectedRole < 0) selectedRole = 0;
        const targetRow = rows[selectedRole];
        if (!targetRow) return;
        pickerRole = targetRow.role;
        mode = "picker";
        filterInput.setValue("");
        filterInput.focused = isFocused;
        pickerCacheKey = "";
        errorMessage = undefined;
        selectCurrentInPicker();
        tui.requestRender();
      };

      const closePicker = () => {
        mode = "dashboard";
        pickerRole = undefined;
        filterInput.setValue("");
        filterInput.focused = false;
        pickerCacheKey = "";
        errorMessage = undefined;
        tui.requestRender();
      };

      const handlePickerQueryChange = (nextQuery: string) => {
        pickerCacheKey = "";
        errorMessage = undefined;
        if (!nextQuery.trim()) {
          selectCurrentInPicker();
        } else {
          pickerIndex = 0;
          pickerScroll = 0;
        }
      };

      const movePickerSelection = (delta: number) => {
        const filtered = getFilteredModels();
        if (filtered.length === 0) return;
        const next = Math.max(0, Math.min(filtered.length - 1, pickerIndex + delta));
        if (next !== pickerIndex) {
          pickerIndex = next;
          tui.requestRender();
        }
      };

      const submitApply = () => {
        if (applying) return;
        applying = true;
        errorMessage = undefined;
        tui.requestRender();

        const targetState = draftState;
        const targetCount = getPreview().length;
        const suggestionModelChanged = targetState.suggestionModel !== savedState.savedSuggestionModel;

        void (async () => {
          try {
            await applyProfiles(targetState);
            if (!disposed) {
              done({
                count: targetCount,
                suggestionModelChanged,
                suggestionModel: targetState.suggestionModel,
              });
            }
          } catch (error) {
            if (!disposed) {
              applying = false;
              errorMessage = errorText(error);
              tui.requestRender();
            }
          }
        })();
      };

      const isCancelKey = (key: string) =>
        keybindings.matches(key, "tui.select.cancel") || matchesKey(key, "escape") || key === "\x1b";

      const isConfirmKey = (key: string) =>
        keybindings.matches(key, "tui.select.confirm") || matchesKey(key, "enter") || key === "\r" || key === "\n";

      const isUpKey = (key: string) => keybindings.matches(key, "tui.select.up") || matchesKey(key, "up");
      const isDownKey = (key: string) => keybindings.matches(key, "tui.select.down") || matchesKey(key, "down");

      const component: Focusable & {
        capturesViewportInput: true;
        invalidate(): void;
        dispose(): void;
        handleInput(key: string): void;
        render(width: number): string[];
      } = {
        capturesViewportInput: true,
        get focused() {
          return isFocused;
        },
        set focused(value: boolean) {
          isFocused = value;
          filterInput.focused = value && mode === "picker";
        },
        invalidate() {
          cachedState = undefined;
          pickerCacheKey = "";
          filterInput.invalidate?.();
        },
        dispose() {
          disposed = true;
          filterInput.focused = false;
        },
        handleInput(key) {
          if (applying || isKittyKeyRelease(key)) return;

          if (matchesKey(key, "ctrl+c") || key === "\x03") {
            done(undefined);
            return;
          }

          if (mode === "picker") {
            if (isCancelKey(key)) {
              closePicker();
              return;
            }

            if (isConfirmKey(key)) {
              const filtered = getFilteredModels();
              const chosen = filtered[pickerIndex];
              if (chosen && pickerRole) {
                if (applyDraftRoleModel(pickerRole, chosen.ref)) {
                  closePicker();
                } else {
                  tui.requestRender();
                }
              }
              return;
            }

            if (isUpKey(key) || matchesKey(key, "ctrl+p")) {
              movePickerSelection(-1);
              return;
            }

            if (isDownKey(key) || matchesKey(key, "ctrl+n")) {
              movePickerSelection(1);
              return;
            }

            if (keybindings.matches(key, "tui.select.pageUp") || matchesKey(key, "pageUp")) {
              movePickerSelection(-lastPickerPageSize);
              return;
            }

            if (keybindings.matches(key, "tui.select.pageDown") || matchesKey(key, "pageDown")) {
              movePickerSelection(lastPickerPageSize);
              return;
            }

            const prevQuery = filterInput.getValue();
            filterInput.handleInput(key);
            const nextQuery = filterInput.getValue();
            if (nextQuery !== prevQuery) {
              handlePickerQueryChange(nextQuery);
            }
            tui.requestRender();
            return;
          }

          // Main dashboard mode
          if (isCancelKey(key) || matchesKey(key, "q")) {
            done(undefined);
            return;
          }

          if (isConfirmKey(key)) {
            submitApply();
            return;
          }

          if (matchesKey(key, "m") || key === "m") {
            openPickerForSelectedRole();
            return;
          }

          const rowCount = getPreview().length;
          const maxIndex = Math.max(0, rowCount - 1);

          if (isUpKey(key) || matchesKey(key, "k")) {
            if (selectedRole > 0) {
              selectedRole -= 1;
              tui.requestRender();
            }
            return;
          }

          if (isDownKey(key) || matchesKey(key, "j")) {
            if (selectedRole < maxIndex) {
              selectedRole += 1;
              tui.requestRender();
            }
            return;
          }

          if (keybindings.matches(key, "tui.select.pageUp") || matchesKey(key, "pageUp")) {
            const next = Math.max(0, selectedRole - lastRolePageSize);
            if (next !== selectedRole) {
              selectedRole = next;
              tui.requestRender();
            }
            return;
          }

          if (keybindings.matches(key, "tui.select.pageDown") || matchesKey(key, "pageDown")) {
            const next = Math.min(maxIndex, selectedRole + lastRolePageSize);
            if (next !== selectedRole) {
              selectedRole = next;
              tui.requestRender();
            }
            return;
          }

          if (matchesKey(key, "tab")) {
            if (rowCount > 0) {
              selectedRole = (selectedRole + 1) % rowCount;
              tui.requestRender();
            }
            return;
          }

          if (matchesKey(key, "left") || matchesKey(key, "h") || key === "-") {
            if (adjustSelectedEffort(-1)) tui.requestRender();
            return;
          }

          if (matchesKey(key, "right") || matchesKey(key, "l") || key === "+" || key === "=") {
            if (adjustSelectedEffort(1)) tui.requestRender();
            return;
          }

          if (matchesKey(key, "home")) {
            if (jumpSelectedEffortEdge("min")) tui.requestRender();
            return;
          }

          if (matchesKey(key, "end")) {
            if (jumpSelectedEffortEdge("max")) tui.requestRender();
            return;
          }

          if (matchesKey(key, "r") || key === "r") {
            if (draftState !== savedState || errorMessage) {
              draftState = savedState;
              errorMessage = undefined;
              tui.requestRender();
            }
          }
        },
        render(width) {
          const rows = getPreview();
          if (rows.length === 0) selectedRole = 0;
          else if (selectedRole >= rows.length) selectedRole = rows.length - 1;
          else if (selectedRole < 0) selectedRole = 0;

          const activeRoleIndex = rows.length > 0 ? selectedRole : -1;
          const activeRole = activeRoleIndex >= 0 ? rows[activeRoleIndex] : undefined;
          const parentModel = sanitizeInlineText(draftState.parentModel ?? "");
          const parentThinking = sanitizeInlineText(draftState.parentThinking ?? "");

          const dirty = draftState !== savedState && !matchesSavedState(draftState);

          const accentColor = (text: string) => theme.fg("accent", text);
          const frameColor =
            mode === "dashboard" && activeRole
              ? theme.getThinkingBorderColor(resolveThinkingColorLevel(activeRole.thinking, parentThinking))
              : accentColor;

          const maxLines = Math.max(4, (tui.terminal.rows || 24) - 2);
          const statusProbeCount = errorMessage || applying ? 1 : 0;
          const minFramedLines = (mode === "picker" ? 5 : 4) + statusProbeCount;
          const framed = width >= 26 && maxLines >= minFramedLines;
          const contentWidth = Math.max(1, framed ? width - 4 : width);

          const statusLines: string[] = [];
          if (errorMessage) {
            statusLines.push(theme.fg("error", truncateToWidth(`Error: ${errorMessage}`, contentWidth, "…")));
          } else if (applying) {
            statusLines.push(theme.fg("warning", truncateToWidth("Applying changes…", contentWidth, "…")));
          }

          const side = frameColor("│");
          const divider = framed ? frameColor(`├${"─".repeat(width - 2)}┤`) : "";
          const bottom = framed ? frameColor(`╰${"─".repeat(width - 2)}╯`) : "";
          const stateBadge = dirty ? theme.fg("warning", "• unsaved") : theme.fg("dim", "saved");

          if (mode === "picker") {
            const available = getAvailableModels();
            const totalOptions = available.length + 1;
            const filtered = getFilteredModels();
            const clampedIdx = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, pickerIndex)) : 0;
            pickerIndex = clampedIdx;
            const pickerQuery = filterInput.getValue();
            const currentRef = getPickerCurrentRef();
            const roleLabel = sanitizeInlineText(pickerRole ?? "");
            const hintLine = footerLine(theme, contentWidth, "picker", {
              dirty,
              applying,
              hasQuery: pickerQuery.length > 0,
            });

            const filterPrefix = contentWidth >= 20 ? `${theme.fg("accent", "Filter")} ` : "";
            const inputBudget = Math.max(1, contentWidth - visibleWidth(filterPrefix));
            const searchLine = `${filterPrefix}${filterInput.render(inputBudget)[0] ?? ""}`;

            const renderPickerList = (budget: number): string[] => {
              lastPickerPageSize = Math.max(1, budget);
              if (budget <= 0) return [];
              if (filtered.length === 0) {
                const emptyText = `No models match "${truncateToWidth(sanitizeInlineText(pickerQuery), Math.max(4, contentWidth - 20), "…")}".`;
                return [theme.fg("dim", truncateToWidth(emptyText, contentWidth, "…"))];
              }

              const { start, end } = computeScrollWindow(filtered.length, clampedIdx, budget, pickerScroll);
              pickerScroll = start;
              const listLines: string[] = [];
              for (let i = start; i < end; i++) {
                const candidate = filtered[i];
                const selected = i === clampedIdx;
                const isCurrent = currentRef !== undefined && candidate.ref === currentRef;
                const pointer = selected ? theme.fg("accent", "▸") : " ";
                const tag = isCurrent
                  ? contentWidth >= 46
                    ? theme.fg("success", " ✓ current")
                    : theme.fg("success", " ✓")
                  : "";
                const refBudget = Math.max(4, contentWidth - 2 - visibleWidth(tag));
                const renderedCandidate =
                  candidate.kind === "inherit"
                    ? renderInheritOption(parentModel, refBudget, selected, theme)
                    : candidate.kind === "off"
                      ? renderOffOption(refBudget, selected, theme)
                      : renderModelRef(candidate.slot, refBudget, selected, theme);
                const rawLine = `${pointer} ${renderedCandidate}${tag}`;
                listLines.push(selected ? highlightRow(rawLine, contentWidth, theme) : rawLine);
              }
              return listLines;
            };

            if (!framed) {
              const unframedTitle = theme.bold(`${roleLabel} (${filtered.length}/${totalOptions})`);
              const listBudget = Math.max(0, maxLines - 3 - statusLines.length);
              return [unframedTitle, searchLine, ...renderPickerList(listBudget), ...statusLines, hintLine].map((line) =>
                truncateToWidth(line, width, "…"),
              );
            }

            const title = theme.bold(contentWidth >= 46 ? `Model · ${roleLabel}` : roleLabel);
            const countBadge =
              filtered.length > 0
                ? frameColor(`${clampedIdx + 1}/${filtered.length}`)
                : theme.fg("dim", `0/${totalOptions}`);
            const top = renderBoxEdge("╭", "╮", title, countBadge, contentWidth, frameColor);

            // Budget: top + search + footer divider + footer + bottom = 5 rows minimum.
            const overhead = 5 + statusLines.length;
            const remaining = Math.max(0, maxLines - overhead);
            const showListDivider = remaining >= 2;
            const afterDivider = showListDivider ? remaining - 1 : remaining;
            const showCurrentLine = showListDivider && afterDivider >= 4 && Boolean(pickerRole);
            const listBudget = Math.max(0, afterDivider - (showCurrentLine ? 1 : 0));
            const listLines = renderPickerList(listBudget);

            const out: string[] = [top, renderFramedLine(searchLine, contentWidth, side)];
            if (showCurrentLine) {
              const currentDisplay =
                currentRef === undefined
                  ? DEFAULT_LABEL
                  : isSuggestionPicker() && currentRef === ""
                    ? "off"
                    : isInherit(currentRef) && parentModel
                      ? `${INHERIT_VALUE} (${parentModel})`
                      : sanitizeInlineText(currentRef);
              const currentLine = `${theme.fg("dim", "Current: ")}${theme.fg("muted", truncateToWidth(currentDisplay, Math.max(1, contentWidth - 9), "…"))}`;
              out.push(renderFramedLine(currentLine, contentWidth, side));
            }
            if (showListDivider) out.push(divider);
            for (const line of listLines) {
              out.push(renderFramedLine(line, contentWidth, side));
            }
            for (const line of statusLines) {
              out.push(renderFramedLine(line, contentWidth, side));
            }
            out.push(divider);
            out.push(renderFramedLine(hintLine, contentWidth, side));
            out.push(bottom);
            return out;
          }

          // Main dashboard view (role rows only, current settings.json)
          const hintLine = footerLine(theme, contentWidth, "dashboard", { dirty, applying });

          if (!framed) {
            const unframedTitle = theme.bold("Subagents · Global");
            const roleBudget = Math.max(0, maxLines - 2 - statusLines.length);
            const tableView = renderRoleRows({
              rows,
              baselineRows,
              parentModel,
              parentThinking,
              contentWidth,
              maxRows: roleBudget,
              theme,
              showHeader: false,
              showChanges: dirty,
              interactive: true,
              selectedRoleIndex: activeRoleIndex,
              currentScroll: roleScroll,
              getSupportedEfforts: getSupportedForRole,
            });
            roleScroll = tableView.scroll;
            lastRolePageSize = tableView.pageSize;
            return [unframedTitle, ...tableView.lines, ...statusLines, hintLine].map((line) =>
              truncateToWidth(line, width, "…"),
            );
          }

          const title = theme.bold("Subagents · Global");
          const top = renderBoxEdge("╭", "╮", title, stateBadge, contentWidth, frameColor);

          // Budget: top + footer divider + footer + bottom = 4 rows minimum.
          const overhead = 4 + statusLines.length;
          const tableBudget = Math.max(0, maxLines - overhead);
          const showTableHeader =
            contentWidth >= 32 && (tableBudget >= 4 || (tableBudget >= 2 && rows.length + 1 <= tableBudget));
          const tableView = renderRoleRows({
            rows,
            baselineRows,
            parentModel,
            parentThinking,
            contentWidth,
            maxRows: tableBudget,
            theme,
            showHeader: showTableHeader,
            showChanges: dirty,
            interactive: true,
            selectedRoleIndex: activeRoleIndex,
            currentScroll: roleScroll,
            getSupportedEfforts: getSupportedForRole,
          });
          roleScroll = tableView.scroll;
          lastRolePageSize = tableView.pageSize;

          const out: string[] = [top];
          for (const line of tableView.lines) {
            out.push(renderFramedLine(line, contentWidth, side));
          }
          for (const line of statusLines) {
            out.push(renderFramedLine(line, contentWidth, side));
          }
          out.push(divider);
          out.push(renderFramedLine(hintLine, contentWidth, side));
          out.push(bottom);
          return out;
        },
      };

      return component;
    },
    { overlay: true, overlayOptions: { width: 76, margin: 1, maxHeight: "88%" } },
  );
}

export default function subagentProfiles(pi: ExtensionAPI) {
  pi.registerCommand("profile", {
    description: "Tune subagent role models and efforts (/profile | status)",
    getArgumentCompletions: getCompletions,
    async handler(args, ctx) {
      const parsed = parseProfileArgs(args);
      if (parsed.kind === "invalid") {
        ctx.ui.notify(parsed.message, "warning");
        return;
      }

      let state: ProfileState;
      try {
        state = loadProfiles(ctx);
      } catch (error) {
        ctx.ui.notify(`Failed to load subagent settings: ${errorText(error)}`, "error");
        return;
      }

      if (parsed.kind === "show") {
        try {
          const rows = buildDisplayRows(state, previewProfiles(state));
          ctx.ui.notify(summarizeProfile(rows, state.parentModel, state.parentThinking), "info");
        } catch (error) {
          ctx.ui.notify(`Failed to preview subagent settings: ${errorText(error)}`, "error");
        }
        return;
      }

      if (ctx.mode !== "tui") {
        let summary = "";
        try {
          summary = summarizeProfile(
            buildDisplayRows(state, previewProfiles(state)),
            state.parentModel,
            state.parentThinking,
          );
        } catch {
          // Fallback when preview fails in non-TUI mode.
        }
        const currentPart = summary ? ` Current: ${summary}.` : "";
        ctx.ui.notify(`Interactive /profile requires a terminal.${currentPart} ${USAGE}`, "warning");
        return;
      }

      let result: ApplyResult;
      try {
        result = await openProfileDashboard(ctx, state);
      } catch (error) {
        ctx.ui.notify(`Failed to open /profile dashboard: ${errorText(error)}`, "error");
        return;
      }

      if (result) {
        if (result.suggestionModelChanged) {
          pi.events.emit(PROMPT_SUGGEST_CONFIG_CHANGED_EVENT, { model: result.suggestionModel });
        }
        const roleCount = Math.max(0, result.count - 1);
        const countText = roleCount === 1 ? "1 role" : `${roleCount} roles`;
        const extra = result.suggestionModelChanged
          ? ` · suggestion model: ${result.suggestionModel ?? "off"}`
          : "";
        ctx.ui.notify(`Applied subagent settings (${countText})${extra}`, "info");
      }
    },
  });
}
