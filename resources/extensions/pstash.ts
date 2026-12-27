import { statSync } from "node:fs";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { withFileLock } from "./lib/atomic-json.ts";
import {
  defaultStorePath,
  deletePrompt,
  extractLastUserPrompt,
  findPromptByName,
  getPstashCompletions,
  loadPrompts,
  markPromptUsed,
  normalizeName,
  parsePstashArgs,
  renamePrompt,
  savePrompts,
  updatePromptText,
  upsertPrompt,
  validateName,
  type PickerMode,
  type StashedPrompt,
} from "./lib/pstash.ts";
import { PstashPicker, type PickerOptions, type PickerResult } from "./lib/pstash/picker.ts";

function storePath(): string {
  return defaultStorePath(getAgentDir());
}

let completionCache: { path: string; mtimeMs: number; size: number; prompts: StashedPrompt[] } | undefined;

function invalidateCompletionCache(): void {
  completionCache = undefined;
}

function loadCachedPromptsForCompletion(): StashedPrompt[] {
  const path = storePath();
  let mtimeMs = -1;
  let size = -1;
  try {
    const fileStats = statSync(path);
    mtimeMs = fileStats.mtimeMs;
    size = fileStats.size;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      completionCache = { path, mtimeMs: -1, size: -1, prompts: [] };
      return [];
    }
    throw err;
  }
  if (
    completionCache &&
    completionCache.path === path &&
    completionCache.mtimeMs === mtimeMs &&
    completionCache.size === size
  ) {
    return completionCache.prompts;
  }
  const prompts = loadPrompts(path);
  completionCache = { path, mtimeMs, size, prompts };
  return prompts;
}

function safeLoadPrompts(ctx?: ExtensionCommandContext): StashedPrompt[] | undefined {
  try {
    return loadPrompts(storePath());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx?.ui.notify(`pstash: ${message}`, "error");
    return undefined;
  }
}

async function changePrompt<T extends { prompts: StashedPrompt[] }>(
  ctx: ExtensionCommandContext, name: string, expected: StashedPrompt | undefined,
  change: (latest: StashedPrompt[]) => T,
): Promise<T | undefined> {
  const path = storePath();
  try {
    return await withFileLock(path, () => {
      const latest = loadPrompts(path);
      const current = findPromptByName(latest, name);
      // Last-use metadata may change while the editor is open; content may not.
      if (current?.id !== expected?.id || current?.name !== expected?.name ||
          current?.updatedAt !== expected?.updatedAt || current?.text !== expected?.text)
        throw Error(`"${name}" changed in another session. Reopen it and retry.`);
      const result = change(latest);
      savePrompts(path, result.prompts);
      invalidateCompletionCache();
      return result;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`pstash: failed to save prompts (${message})`, "error");
    return undefined;
  }
}

async function insertPrompt(prompt: StashedPrompt, ctx: ExtensionCommandContext): Promise<void> {
  const path = storePath();
  try {
    await withFileLock(path, () => {
      const latest = loadPrompts(path);
      if (!latest.some(p => p.id === prompt.id)) return;
      savePrompts(path, markPromptUsed(latest, prompt.id));
      invalidateCompletionCache();
    });
  } catch {
    // Still paste the prompt into the editor even if updating lastUsedAt fails.
  }
  ctx.ui.setEditorText(prompt.text);
  ctx.ui.notify(`Inserted "${prompt.name}"`, "info");
}

async function promptForValidName(
  ctx: ExtensionCommandContext,
  title: string,
  placeholder: string,
): Promise<string | undefined> {
  while (true) {
    const input = await ctx.ui.input(title, placeholder);
    if (input === undefined) return undefined;
    const error = validateName(input);
    if (!error) return normalizeName(input);
    ctx.ui.notify(error, "warning");
  }
}

async function saveFlow(
  prompts: StashedPrompt[],
  ctx: ExtensionCommandContext,
  options: { initialName?: string; prefillText?: string } = {},
): Promise<{ prompts: StashedPrompt[]; saved?: StashedPrompt }> {
  let name = options.initialName;
  if (name !== undefined) {
    const error = validateName(name);
    if (error) {
      ctx.ui.notify(error, "error");
      return { prompts };
    }
    name = normalizeName(name);
  } else {
    name = await promptForValidName(ctx, "Prompt name:", "e.g. review-pr");
    if (!name) return { prompts };
  }

  const latestBeforeConfirm = safeLoadPrompts(ctx);
  if (!latestBeforeConfirm) return { prompts };

  const existing = findPromptByName(latestBeforeConfirm, name);
  if (existing) {
    const overwrite = await ctx.ui.confirm(
      "Overwrite saved prompt?",
      `"${existing.name}" already exists. Overwrite it?`,
    );
    if (!overwrite) return { prompts: latestBeforeConfirm };
  }

  const prefill = options.prefillText ?? existing?.text ?? "";
  const text = await ctx.ui.editor(`Prompt text for "${name}":`, prefill);
  if (text === undefined) return { prompts: latestBeforeConfirm };
  if (!text.trim()) {
    ctx.ui.notify("Prompt text cannot be empty.", "warning");
    return { prompts: latestBeforeConfirm };
  }

  const result = await changePrompt(ctx, name, existing, latest => upsertPrompt(latest, name, text));
  if (!result) return { prompts: latestBeforeConfirm };
  const { prompts: next, entry, replaced } = result;
  ctx.ui.notify(`${replaced ? "Updated" : "Saved"} prompt "${entry.name}"`, "info");
  return { prompts: next, saved: entry };
}

async function editFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; updated?: StashedPrompt }> {
  const edited = await ctx.ui.editor(`Edit prompt "${target.name}":`, target.text);
  if (edited === undefined) return { prompts };
  if (!edited.trim()) {
    ctx.ui.notify("Prompt text cannot be empty.", "warning");
    return { prompts };
  }
  if (edited === target.text) {
    ctx.ui.notify("No changes made.", "info");
    return { prompts, updated: target };
  }

  const result = await changePrompt(ctx, target.name, target, latest => updatePromptText(latest, target.id, edited));
  if (!result) return { prompts };
  ctx.ui.notify(`Updated prompt "${result.entry.name}"`, "info");
  return { prompts: result.prompts, updated: result.entry };
}

async function renameFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; renamed?: StashedPrompt }> {
  const newName = await promptForValidName(ctx, `Rename "${target.name}" to:`, target.name);
  if (!newName) return { prompts };
  if (newName === target.name) {
    ctx.ui.notify("Name unchanged.", "info");
    return { prompts, renamed: target };
  }

  const result = await changePrompt(ctx, target.name, target, latest => renamePrompt(latest, target.id, newName));
  if (!result) return { prompts };
  ctx.ui.notify(`Renamed "${target.name}" → "${result.entry.name}"`, "info");
  return { prompts: result.prompts, renamed: result.entry };
}

async function deleteFlow(
  prompts: StashedPrompt[],
  target: StashedPrompt,
  ctx: ExtensionCommandContext,
): Promise<{ prompts: StashedPrompt[]; deleted: boolean }> {
  const confirmed = await ctx.ui.confirm(
    "Delete saved prompt?",
    `Delete "${target.name}"? This cannot be undone.`,
  );
  if (!confirmed) return { prompts, deleted: false };

  const result = await changePrompt(ctx, target.name, target, latest => ({ prompts: deletePrompt(latest, target.id) }));
  if (!result) return { prompts, deleted: false };
  ctx.ui.notify(`Deleted prompt "${target.name}"`, "info");
  return { prompts: result.prompts, deleted: true };
}

async function openPicker(
  ctx: ExtensionCommandContext,
  options: PickerOptions,
): Promise<PickerResult> {
  const blockedMessage =
    options.mode === "edit"
      ? "Select a prompt to edit"
      : options.mode === "rename"
        ? "Select a prompt to rename"
        : options.mode === "delete"
          ? "Select a prompt to delete"
          : "Select a saved prompt";

  const result = await ctx.ui.custom<PickerResult>(
    (tui, theme, keybindings, done) => new PstashPicker(tui, theme, keybindings, done, options),
    {
      overlay: true,
      overlayOptions: { width: "78%", minWidth: 44, maxHeight: "82%", margin: 1 },
      blocked: { kind: "question", message: blockedMessage },
    },
  );
  return result ?? { type: "cancel" };
}

async function runBrowseLoop(initialPrompts: StashedPrompt[], ctx: ExtensionCommandContext): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("pstash picker requires interactive TUI mode.", "error");
    return;
  }

  let prompts = initialPrompts;
  let selectedId: string | undefined;
  let query = "";

  while (true) {
    const result = await openPicker(ctx, {
      mode: "browse",
      prompts,
      initialSelectedId: selectedId,
      initialQuery: query,
    });

    if (result.type === "cancel") return;

    if (result.type === "select") {
      await insertPrompt(result.prompt, ctx);
      return;
    }

    query = result.query;

    if (result.type === "new") {
      const { prompts: next, saved } = await saveFlow(prompts, ctx);
      prompts = next;
      if (saved) {
        selectedId = saved.id;
        query = "";
      }
      continue;
    }

    if (result.type === "edit") {
      const { prompts: next, updated } = await editFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = updated?.id ?? result.prompt.id;
      continue;
    }

    if (result.type === "rename") {
      const { prompts: next, renamed } = await renameFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = renamed?.id ?? result.prompt.id;
      continue;
    }

    if (result.type === "delete") {
      const { prompts: next, deleted } = await deleteFlow(prompts, result.prompt, ctx);
      prompts = next;
      selectedId = deleted ? undefined : result.prompt.id;
    }
  }
}

async function resolveTargetPrompt(
  prompts: StashedPrompt[],
  name: string | undefined,
  mode: Exclude<PickerMode, "browse">,
  ctx: ExtensionCommandContext,
): Promise<StashedPrompt | undefined> {
  if (prompts.length === 0) {
    ctx.ui.notify("No saved prompts yet. Use /pstash save to add one.", "info");
    return undefined;
  }

  if (name) {
    const found = findPromptByName(prompts, name);
    if (!found) {
      ctx.ui.notify(`No saved prompt named "${name}".`, "warning");
      return undefined;
    }
    return found;
  }

  if (ctx.mode !== "tui") {
    ctx.ui.notify(`Specify a prompt name: /pstash ${mode} <name>`, "error");
    return undefined;
  }

  const picked = await openPicker(ctx, { mode, prompts });
  return picked.type === "select" ? picked.prompt : undefined;
}

export default function pstash(pi: ExtensionAPI) {
  pi.registerCommand("pstash", {
    description: "Browse, save, edit, and insert frequently used prompts",
    getArgumentCompletions: (prefix: string) => {
      try {
        return getPstashCompletions(prefix, loadCachedPromptsForCompletion());
      } catch {
        return null;
      }
    },
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("pstash requires an interactive UI.", "error");
        return;
      }

      const prompts = safeLoadPrompts(ctx);
      if (!prompts) return;

      const command = parsePstashArgs(args);

      switch (command.kind) {
        case "picker":
          await runBrowseLoop(prompts, ctx);
          return;

        case "insert": {
          const match = findPromptByName(prompts, command.name);
          if (!match) {
            ctx.ui.notify(`No saved prompt named "${command.name}". Run /pstash to browse.`, "warning");
            return;
          }
          await insertPrompt(match, ctx);
          return;
        }

        case "save":
          await saveFlow(prompts, ctx, { initialName: command.name });
          return;

        case "save-last": {
          const lastPrompt = extractLastUserPrompt(ctx.sessionManager.getBranch());
          if (!lastPrompt) {
            ctx.ui.notify("No previous user prompt found in this session branch.", "warning");
            return;
          }
          await saveFlow(prompts, ctx, { initialName: command.name, prefillText: lastPrompt });
          return;
        }

        case "edit": {
          const target = await resolveTargetPrompt(prompts, command.name, "edit", ctx);
          if (target) await editFlow(prompts, target, ctx);
          return;
        }

        case "rename": {
          const target = await resolveTargetPrompt(prompts, command.name, "rename", ctx);
          if (target) await renameFlow(prompts, target, ctx);
          return;
        }

        case "delete": {
          const target = await resolveTargetPrompt(prompts, command.name, "delete", ctx);
          if (target) await deleteFlow(prompts, target, ctx);
          return;
        }
      }
    },
  });
}
