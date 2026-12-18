import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

export interface StashedPrompt {
  id: string;
  name: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export interface PstashStoreData {
  version: 1;
  prompts: StashedPrompt[];
}

export interface ShortcutHint {
  key: string;
  label: string;
}

export interface PstashCompletionItem {
  value: string;
  label: string;
  description?: string;
}

export type PstashCommand =
  | { kind: "picker" }
  | { kind: "insert"; name: string }
  | { kind: "save"; name?: string }
  | { kind: "save-last"; name?: string }
  | { kind: "edit"; name?: string }
  | { kind: "rename"; name?: string }
  | { kind: "delete"; name?: string };

export type PickerMode = "browse" | "edit" | "rename" | "delete";

export const SUBCOMMANDS = [
  { name: "save", description: "Save a new prompt" },
  { name: "save-last", description: "Save the last prompt sent in this session" },
  { name: "edit", description: "Edit a saved prompt" },
  { name: "rename", description: "Rename a saved prompt" },
  { name: "delete", description: "Delete a saved prompt" },
] as const;

const RESERVED_NAMES = new Set<string>(SUBCOMMANDS.map((entry) => entry.name));
const NAME_SUBCOMMANDS = new Set<string>(["edit", "rename", "delete"]);

export function defaultStorePath(agentDir?: string): string {
  const dir = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(dir, "pstash.json");
}

export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export function validateName(name: string): string | undefined {
  const normalized = normalizeName(name);
  if (!normalized) return "Prompt name cannot be empty.";
  if (RESERVED_NAMES.has(normalized.toLowerCase())) {
    return `Name "${normalized}" is reserved for a /pstash subcommand.`;
  }
  return undefined;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseEntry(raw: unknown): StashedPrompt | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === "string" ? normalizeName(record.name) : "";
  const text = typeof record.text === "string" ? record.text : undefined;
  if (!name || text === undefined) return undefined;
  const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : randomUUID();
  const createdAt = isFiniteTimestamp(record.createdAt) ? record.createdAt : 0;
  const updatedAt = isFiniteTimestamp(record.updatedAt) ? record.updatedAt : createdAt;
  const lastUsedAt = isFiniteTimestamp(record.lastUsedAt) ? record.lastUsedAt : undefined;
  return lastUsedAt !== undefined
    ? { id, name, text, createdAt, updatedAt, lastUsedAt }
    : { id, name, text, createdAt, updatedAt };
}

export function loadPrompts(filePath: string): StashedPrompt[] {
  if (!existsSync(filePath)) return [];
  const rawText = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  if (!rawText.trim()) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${filePath}: ${message}`);
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).prompts)
      ? ((parsed as Record<string, unknown>).prompts as unknown[])
      : undefined;

  if (!rawList) {
    throw new Error(`Unexpected format in ${filePath}: expected { "version": 1, "prompts": [...] }.`);
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  const prompts: StashedPrompt[] = [];

  for (const item of rawList) {
    const entry = parseEntry(item);
    if (!entry) continue;
    const lowerName = entry.name.toLowerCase();
    if (seenNames.has(lowerName)) continue;
    seenNames.add(lowerName);
    const id = seenIds.has(entry.id) ? randomUUID() : entry.id;
    seenIds.add(id);
    prompts.push(id === entry.id ? entry : { ...entry, id });
  }

  return sortPrompts(prompts);
}

export function savePrompts(filePath: string, prompts: readonly StashedPrompt[]): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const payload: PstashStoreData = {
    version: 1,
    prompts: sortPrompts(prompts),
  };
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function sortPrompts(prompts: readonly StashedPrompt[]): StashedPrompt[] {
  return [...prompts].sort((a, b) => {
    const aTime = Math.max(a.lastUsedAt ?? 0, a.updatedAt, a.createdAt);
    const bTime = Math.max(b.lastUsedAt ?? 0, b.updatedAt, b.createdAt);
    if (bTime !== aTime) return bTime - aTime;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
}

export function findPromptByName(prompts: readonly StashedPrompt[], name: string): StashedPrompt | undefined {
  const target = normalizeName(name).toLowerCase();
  if (!target) return undefined;
  return prompts.find((prompt) => prompt.name.toLowerCase() === target);
}

export function findPromptById(prompts: readonly StashedPrompt[], id: string): StashedPrompt | undefined {
  return prompts.find((prompt) => prompt.id === id);
}

export function filterPrompts(prompts: readonly StashedPrompt[], query: string): StashedPrompt[] {
  const sorted = sortPrompts(prompts);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return sorted;

  const fullQuery = terms.join(" ");
  const scored: Array<{ prompt: StashedPrompt; rank: number; order: number }> = [];

  for (let i = 0; i < sorted.length; i++) {
    const prompt = sorted[i]!;
    const lowerName = prompt.name.toLowerCase();
    const lowerText = prompt.text.toLowerCase();
    if (!terms.every((term) => lowerName.includes(term) || lowerText.includes(term))) {
      continue;
    }

    let rank = 3;
    if (lowerName === fullQuery) rank = 0;
    else if (lowerName.startsWith(fullQuery) || terms.every((term) => lowerName.startsWith(term))) rank = 1;
    else if (terms.every((term) => lowerName.includes(term))) rank = 2;

    scored.push({ prompt, rank, order: i });
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order));
  return scored.map((entry) => entry.prompt);
}

export function upsertPrompt(
  prompts: readonly StashedPrompt[],
  rawName: string,
  text: string,
  now = Date.now(),
): { prompts: StashedPrompt[]; entry: StashedPrompt; replaced: boolean } {
  const nameError = validateName(rawName);
  if (nameError) throw new Error(nameError);
  const name = normalizeName(rawName);
  const existing = findPromptByName(prompts, name);

  if (existing) {
    const updated: StashedPrompt = {
      ...existing,
      name,
      text,
      updatedAt: now,
    };
    const next = prompts.map((item) => (item.id === existing.id ? updated : item));
    return { prompts: sortPrompts(next), entry: updated, replaced: true };
  }

  const created: StashedPrompt = {
    id: randomUUID(),
    name,
    text,
    createdAt: now,
    updatedAt: now,
  };
  return { prompts: sortPrompts([created, ...prompts]), entry: created, replaced: false };
}

export function updatePromptText(
  prompts: readonly StashedPrompt[],
  id: string,
  text: string,
  now = Date.now(),
): { prompts: StashedPrompt[]; entry: StashedPrompt } {
  const existing = findPromptById(prompts, id);
  if (!existing) throw new Error("Prompt not found.");
  const updated: StashedPrompt = { ...existing, text, updatedAt: now };
  return {
    prompts: sortPrompts(prompts.map((item) => (item.id === id ? updated : item))),
    entry: updated,
  };
}

export function renamePrompt(
  prompts: readonly StashedPrompt[],
  id: string,
  rawNewName: string,
  now = Date.now(),
): { prompts: StashedPrompt[]; entry: StashedPrompt } {
  const existing = findPromptById(prompts, id);
  if (!existing) throw new Error("Prompt not found.");

  const nameError = validateName(rawNewName);
  if (nameError) throw new Error(nameError);
  const newName = normalizeName(rawNewName);

  const conflict = findPromptByName(prompts, newName);
  if (conflict && conflict.id !== id) {
    throw new Error(`A prompt named "${conflict.name}" already exists.`);
  }

  const updated: StashedPrompt = { ...existing, name: newName, updatedAt: now };
  return {
    prompts: sortPrompts(prompts.map((item) => (item.id === id ? updated : item))),
    entry: updated,
  };
}

export function deletePrompt(prompts: readonly StashedPrompt[], id: string): StashedPrompt[] {
  return sortPrompts(prompts.filter((item) => item.id !== id));
}

export function markPromptUsed(
  prompts: readonly StashedPrompt[],
  id: string,
  now = Date.now(),
): StashedPrompt[] {
  return sortPrompts(
    prompts.map((item) => (item.id === id ? { ...item, lastUsedAt: now } : item)),
  );
}

export function parsePstashArgs(rawArgs: string): PstashCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: "picker" };

  const match = /^(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (!match) return { kind: "picker" };

  const head = match[1]!.toLowerCase();
  const rest = match[2] ? normalizeName(match[2]) : undefined;

  if (head === "save" || head === "save-last" || head === "edit" || head === "rename" || head === "delete") {
    return rest ? { kind: head, name: rest } : { kind: head };
  }

  return { kind: "insert", name: normalizeName(trimmed) };
}

export function getPstashCompletions(
  prefix: string,
  prompts: readonly StashedPrompt[],
): PstashCompletionItem[] | null {
  const trimmedStart = prefix.trimStart();
  const spaceIndex = trimmedStart.search(/\s/);

  if (spaceIndex !== -1) {
    const sub = trimmedStart.slice(0, spaceIndex).toLowerCase();
    const rest = trimmedStart.slice(spaceIndex + 1).trimStart();
    if (NAME_SUBCOMMANDS.has(sub)) {
      const matches = filterPrompts(prompts, rest).map((prompt) => ({
        value: `${sub} ${prompt.name}`,
        label: prompt.name,
        description: singleLinePreview(prompt.text, 60),
      }));
      return matches.length > 0 ? matches : null;
    }

    const directMatches = filterPrompts(prompts, trimmedStart).map((prompt) => ({
      value: prompt.name,
      label: prompt.name,
      description: singleLinePreview(prompt.text, 60),
    }));
    return directMatches.length > 0 ? directMatches : null;
  }

  const lower = trimmedStart.toLowerCase();
  const subMatches: PstashCompletionItem[] = SUBCOMMANDS.filter((entry) => entry.name.startsWith(lower)).map(
    (entry) => ({
      value: entry.name,
      label: entry.name,
      description: entry.description,
    }),
  );

  const promptMatches: PstashCompletionItem[] = filterPrompts(prompts, trimmedStart).map((prompt) => ({
    value: prompt.name,
    label: prompt.name,
    description: singleLinePreview(prompt.text, 60),
  }));

  const combined = [...promptMatches, ...subMatches];
  return combined.length > 0 ? combined : null;
}

export function sanitizeDisplayText(text: string): string {
  return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function singleLinePreview(text: string, maxChars = 80): string {
  const compact = sanitizeDisplayText(text).replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function previewLines(text: string, maxLines: number): { lines: string[]; remaining: number } {
  const cleaned = sanitizeDisplayText(text);
  const all = cleaned.split("\n");
  if (maxLines <= 0) return { lines: [], remaining: all.length };
  if (all.length <= maxLines) return { lines: all, remaining: 0 };
  return {
    lines: all.slice(0, maxLines),
    remaining: all.length - maxLines,
  };
}

export function pickerShortcuts(options: {
  mode: PickerMode;
  hasSelection: boolean;
  hasFilter: boolean;
}): ShortcutHint[] {
  const { mode, hasSelection, hasFilter } = options;

  if (mode !== "browse") {
    const verb = mode === "edit" ? "edit" : mode === "rename" ? "rename" : "delete";
    const hints: ShortcutHint[] = [];
    if (hasSelection) {
      hints.push({ key: "Enter", label: verb }, { key: "↑↓", label: "move" });
    } else if (hasFilter) {
      hints.push({ key: "Backspace", label: "clear filter" });
    }
    hints.push({ key: "Esc", label: "cancel" });
    return hints;
  }

  if (!hasSelection) {
    const hints: ShortcutHint[] = [{ key: "Ctrl+N", label: "new" }];
    if (hasFilter) hints.push({ key: "Backspace", label: "clear filter" });
    hints.push({ key: "Esc", label: "close" });
    return hints;
  }

  return [
    { key: "Enter", label: "insert" },
    { key: "↑↓", label: "move" },
    { key: "Ctrl+N", label: "new" },
    { key: "Ctrl+E", label: "edit" },
    { key: "Ctrl+R", label: "rename" },
    { key: "Ctrl+D", label: "delete" },
    { key: "Esc", label: "close" },
  ];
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

export function extractLastUserPrompt(branch: readonly unknown[]): string | undefined {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== "message") continue;
    const message = record.message;
    if (!message || typeof message !== "object") continue;
    const msg = message as Record<string, unknown>;
    if (msg.role !== "user") continue;

    if (typeof msg.content === "string") {
      if (msg.content.trim()) return msg.content;
      continue;
    }

    if (Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const block of msg.content) {
        if (
          block &&
          typeof block === "object" &&
          (block as Record<string, unknown>).type === "text" &&
          typeof (block as Record<string, unknown>).text === "string"
        ) {
          parts.push((block as Record<string, unknown>).text as string);
        }
      }
      const joined = parts.join("\n");
      if (joined.trim()) return joined;
    }
  }
  return undefined;
}
