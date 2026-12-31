import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { isPlainObject, readJsonObject, withFileLock, writeJsonAtomic } from "./atomic-json.ts";
import { resolvePromptSuggestModelRef } from "./prompt-suggest/config.ts";

export const NATIVE_ROLES = [
  "scout",
  "reporter",
  "researcher",
  "worker",
  "delegate",
  "reviewer",
  "evidence-auditor",
  "maintainer",
  "oracle",
] as const;

export type NativeRole = (typeof NATIVE_ROLES)[number];

export const INHERIT = "inherit" as const;
export type RoleThinking = typeof INHERIT | ThinkingLevel;

type RoleEfforts = Partial<Record<NativeRole, RoleThinking>>;
type RoleModels = Partial<Record<NativeRole, string>>;

const DEFAULT_DISPLAY = "default";
const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

const EXTENDED_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const NATIVE_ROLE_SET = new Set<string>(NATIVE_ROLES);

export interface ProfileModelSlot {
  provider: string;
  id: string;
  ref: string;
  reasoning: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
}

export interface ProfileEntry {
  role: NativeRole;
  model: string;
  thinking: RoleThinking;
}

export const SUGGESTION_MODEL_ROLE = "suggestion model" as const;

export interface ProfileState {
  efforts: RoleEfforts;
  savedEfforts: RoleEfforts;
  roleModels: RoleModels;
  savedRoleModels: RoleModels;
  suggestionModel: string | undefined;
  savedSuggestionModel: string | undefined;
  availableModels: readonly ProfileModelSlot[];
  availableSuggestionModels: readonly ProfileModelSlot[];
  parentModel: string;
  parentThinking: string;
  settingsPath: string;
  projectSettingsPath: string | null;
  maxThinking: ThinkingLevel | null;
}

type ModelCandidate = {
  provider: string;
  id: string;
  type?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null | undefined>;
};

interface ParsedSubagentSettings {
  agentOverrides: Record<string, Record<string, unknown>>;
  agentOverridesByProvider: Record<string, Record<string, unknown>>;
  maxThinking?: ThinkingLevel;
}

function assertRole(role: string): asserts role is NativeRole {
  if (!NATIVE_ROLES.includes(role as NativeRole)) {
    throw new Error(`Invalid role: ${role}`);
  }
}

function parseOptionalThinkingLevel(value: unknown): ThinkingLevel | undefined {
  return EXTENDED_THINKING_LEVELS.find((level) => level === value);
}

function splitModelThinkingSuffix(ref: string): { model: string; thinking?: ThinkingLevel } {
  const colonIdx = ref.lastIndexOf(":");
  if (colonIdx <= 0) return { model: ref };
  const suffix = ref.slice(colonIdx + 1);
  const thinking = parseOptionalThinkingLevel(suffix);
  if (!thinking) return { model: ref };
  const baseModel = ref.slice(0, colonIdx);
  if (!baseModel || baseModel.endsWith("/")) return { model: ref };
  return { model: baseModel, thinking };
}

function parseThinkingLevel(value: unknown, label: string): ThinkingLevel {
  const found = parseOptionalThinkingLevel(value);
  if (!found) {
    throw new Error(`Invalid ${label}: expected one of ${EXTENDED_THINKING_LEVELS.join(", ")}, got ${String(value)}.`);
  }
  return found;
}

function parseRoleThinking(value: unknown, label: string): RoleThinking {
  if (value === INHERIT) return INHERIT;
  const found = EXTENDED_THINKING_LEVELS.find((level) => level === value);
  if (!found) {
    throw new Error(
      `Invalid ${label}: expected one of ${INHERIT}, ${EXTENDED_THINKING_LEVELS.join(", ")}, got ${String(value)}.`,
    );
  }
  return found;
}

function validateModelRef(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: expected a provider/model string.`);
  }
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (!trimmed || /\s/.test(trimmed) || slash <= 0 || slash === trimmed.length - 1) {
    throw new Error(`Invalid ${label}: expected a provider/model string, got "${value}".`);
  }
  return trimmed;
}

function parseSubagentSettings(settings: Record<string, unknown>, filePath: string): ParsedSubagentSettings {
  const subagents = settings.subagents;
  if (subagents === undefined) {
    return { agentOverrides: {}, agentOverridesByProvider: {} };
  }
  if (!isPlainObject(subagents)) {
    throw new Error(`Invalid ${filePath} "subagents": expected an object.`);
  }

  const agentOverrides: Record<string, Record<string, unknown>> = {};
  if (subagents.agentOverrides !== undefined) {
    if (!isPlainObject(subagents.agentOverrides)) {
      throw new Error(`Invalid ${filePath} "subagents.agentOverrides": expected an object.`);
    }
    for (const [role, value] of Object.entries(subagents.agentOverrides)) {
      if (!isPlainObject(value)) {
        throw new Error(`Invalid ${filePath} "subagents.agentOverrides.${role}": expected an object.`);
      }
      agentOverrides[role] = value;
    }
  }

  const agentOverridesByProvider: Record<string, Record<string, unknown>> = {};
  if (subagents.agentOverridesByProvider !== undefined) {
    if (!isPlainObject(subagents.agentOverridesByProvider)) {
      throw new Error(`Invalid ${filePath} "subagents.agentOverridesByProvider": expected an object.`);
    }
    for (const [provider, value] of Object.entries(subagents.agentOverridesByProvider)) {
      if (!isPlainObject(value)) {
        throw new Error(`Invalid ${filePath} "subagents.agentOverridesByProvider.${provider}": expected an object.`);
      }
      agentOverridesByProvider[provider] = value;
    }
  }

  const maxThinking =
    subagents.maxThinking !== undefined
      ? parseThinkingLevel(subagents.maxThinking, `${filePath} "subagents.maxThinking"`)
      : undefined;

  return { agentOverrides, agentOverridesByProvider, maxThinking };
}

function extractRoleOverrides(
  parsed: ParsedSubagentSettings,
  filePath: string,
): { roleModels: RoleModels; efforts: RoleEfforts } {
  const roleModels: RoleModels = {};
  const efforts: RoleEfforts = {};

  for (const role of NATIVE_ROLES) {
    const override = parsed.agentOverrides[role];
    if (!override) continue;

    let suffixThinking: ThinkingLevel | undefined;
    if (override.model !== undefined) {
      if (override.model === false) {
        roleModels[role] = INHERIT;
      } else if (typeof override.model === "string") {
        const trimmed = override.model.trim();
        if (!trimmed || trimmed === INHERIT) {
          roleModels[role] = INHERIT;
        } else {
          const parsedModel = splitModelThinkingSuffix(trimmed);
          roleModels[role] = parsedModel.model;
          suffixThinking = parsedModel.thinking;
        }
      } else {
        throw new Error(
          `Invalid ${filePath} "subagents.agentOverrides.${role}.model": expected a string or false.`,
        );
      }
    }

    if (override.thinking !== undefined) {
      if (override.thinking === false) {
        // pi-subagents clears frontmatter/defaultThinking via thinking: false.
        efforts[role] = INHERIT;
      } else {
        const found = parseOptionalThinkingLevel(override.thinking);
        if (!found) {
          throw new Error(
            `Invalid ${filePath} "subagents.agentOverrides.${role}.thinking": expected one of ${EXTENDED_THINKING_LEVELS.join(", ")}, or false, got ${String(override.thinking)}.`,
          );
        }
        efforts[role] = found;
      }
    }

    if (suffixThinking !== undefined) {
      // pi-subagents and hc-role-model both give a :thinking suffix precedence over agentOverrides.<role>.thinking.
      efforts[role] = suffixThinking;
    }
  }

  return { roleModels, efforts };
}

function assertNoConflicts(
  globalParsed: ParsedSubagentSettings,
  globalPath: string,
  projectParsed: ParsedSubagentSettings | null,
  projectPath: string | null,
): void {
  const conflicts: string[] = [];

  for (const [provider, roles] of Object.entries(globalParsed.agentOverridesByProvider)) {
    for (const role of Object.keys(roles)) {
      if (NATIVE_ROLE_SET.has(role)) {
        conflicts.push(`${globalPath}: subagents.agentOverridesByProvider.${provider}.${role}`);
      }
    }
  }

  if (projectParsed && projectPath) {
    for (const [role, override] of Object.entries(projectParsed.agentOverrides)) {
      if (!NATIVE_ROLE_SET.has(role)) continue;
      if (override.model !== undefined) {
        conflicts.push(`${projectPath}: subagents.agentOverrides.${role}.model`);
      }
      if (override.thinking !== undefined) {
        conflicts.push(`${projectPath}: subagents.agentOverrides.${role}.thinking`);
      }
    }
    for (const [provider, roles] of Object.entries(projectParsed.agentOverridesByProvider)) {
      for (const role of Object.keys(roles)) {
        if (NATIVE_ROLE_SET.has(role)) {
          conflicts.push(`${projectPath}: subagents.agentOverridesByProvider.${provider}.${role}`);
        }
      }
    }
  }

  if (conflicts.length > 0) {
    throw new Error(
      `Subagent profile conflicts detected (remove or resolve before applying):\n- ${conflicts.join("\n- ")}`,
    );
  }
}

function getSupportedThinkingLevels(slot: ProfileModelSlot): ThinkingLevel[] {
  if (!slot.reasoning) return ["off"];
  const supported = EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = slot.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
  return supported.length > 0 ? supported : ["off"];
}

function clampToMaxThinking(requested: ThinkingLevel, maxThinking: ThinkingLevel | null): ThinkingLevel {
  if (maxThinking === null) return requested;
  const capIdx = EXTENDED_THINKING_LEVELS.indexOf(maxThinking);
  const reqIdx = EXTENDED_THINKING_LEVELS.indexOf(requested);
  return reqIdx > capIdx ? maxThinking : requested;
}

function clampThinkingForModel(
  slot: ProfileModelSlot,
  requested: ThinkingLevel,
  maxThinking: ThinkingLevel | null,
): ThinkingLevel {
  const supported = getSupportedThinkingLevels(slot);
  let effective: ThinkingLevel;
  if (supported.includes(requested)) {
    effective = requested;
  } else {
    const idx = EXTENDED_THINKING_LEVELS.indexOf(requested);
    effective = supported[0] ?? "off";
    let matched = false;
    for (let i = idx + 1; i < EXTENDED_THINKING_LEVELS.length; i++) {
      const candidate = EXTENDED_THINKING_LEVELS[i];
      if (supported.includes(candidate)) {
        effective = candidate;
        matched = true;
        break;
      }
    }
    if (!matched) {
      for (let i = idx - 1; i >= 0; i--) {
        const candidate = EXTENDED_THINKING_LEVELS[i];
        if (supported.includes(candidate)) {
          effective = candidate;
          break;
        }
      }
    }
  }

  if (maxThinking !== null) {
    const capIdx = EXTENDED_THINKING_LEVELS.indexOf(maxThinking);
    const effIdx = EXTENDED_THINKING_LEVELS.indexOf(effective);
    if (effIdx > capIdx) {
      const capped = supported.filter((level) => EXTENDED_THINKING_LEVELS.indexOf(level) <= capIdx);
      effective = capped.at(-1) ?? supported[0] ?? "off";
    }
  }

  return effective;
}

function toSlot(model: ModelCandidate): ProfileModelSlot {
  const slot: ProfileModelSlot = {
    provider: model.provider,
    id: model.id,
    ref: `${model.provider}/${model.id}`,
    reasoning: Boolean(model.reasoning),
  };
  if (isPlainObject(model.thinkingLevelMap)) {
    slot.thinkingLevelMap = { ...model.thinkingLevelMap };
  }
  return slot;
}

function eligibleModel(slot: ProfileModelSlot): boolean {
  return !/haiku[-_.]4[.-]5(?:$|[-_.:])/i.test(slot.id);
}

function getAllAvailableChatModels(ctx: ExtensionCommandContext): ProfileModelSlot[] {
  const raw = ctx.modelRegistry.getAvailable() as unknown as ModelCandidate[];
  const byRef = new Map<string, ProfileModelSlot>();
  for (const model of raw) {
    if (!model || typeof model.provider !== "string" || typeof model.id !== "string") continue;
    if (model.type !== undefined && model.type !== "chat") continue;
    const provider = model.provider.trim();
    const id = model.id.trim();
    if (!provider || !id) continue;
    const ref = `${provider}/${id}`;
    if (!byRef.has(ref)) {
      byRef.set(ref, toSlot({ ...model, provider, id }));
    }
  }
  return [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref));
}

function getAvailableChatModels(allModels: readonly ProfileModelSlot[]): ProfileModelSlot[] {
  return allModels.filter(eligibleModel);
}

function resolveParentModel(ctx: ExtensionCommandContext): string {
  const provider = typeof ctx.model?.provider === "string" ? ctx.model.provider.trim() : "";
  const id = typeof ctx.model?.id === "string" ? ctx.model.id.trim() : "";
  return provider && id ? `${provider}/${id}` : DEFAULT_DISPLAY;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realpathOrResolve(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

function getHomeRealpaths(): Set<string> {
  const windowsProfile =
    process.env.HOMEDRIVE && process.env.HOMEPATH
      ? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
      : undefined;
  return new Set(
    [homedir(), process.env.HOME, process.env.USERPROFILE, windowsProfile]
      .filter((value): value is string => Boolean(value?.trim()))
      .filter(isDirectory)
      .map((value) => realpathOrResolve(value)),
  );
}

function findProjectSettingsPath(cwd: string): string | null {
  if (!cwd) return null;
  const homeDirs = getHomeRealpaths();
  let currentDir = resolve(cwd);
  while (true) {
    // ~/.pi is user configuration, never an implicit project root.
    if (isDirectory(currentDir) && homeDirs.has(realpathOrResolve(currentDir))) {
      return null;
    }
    const candidate = join(currentDir, ".pi", "settings.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

function resolveDefaultThinking(
  globalSettings: Record<string, unknown>,
  projectSettings: Record<string, unknown> | null,
  parentThinking?: string,
): string {
  const explicit = typeof parentThinking === "string" ? parentThinking.trim() : "";
  if (explicit) return explicit;
  const projectDefault = parseOptionalThinkingLevel(projectSettings?.defaultThinkingLevel);
  if (projectDefault) return projectDefault;
  const globalDefault = parseOptionalThinkingLevel(globalSettings.defaultThinkingLevel);
  if (globalDefault) return globalDefault;
  return DEFAULT_THINKING_LEVEL;
}

function getEffectiveMaxThinking(
  globalParsed: ParsedSubagentSettings,
  projectParsed: ParsedSubagentSettings | null,
): ThinkingLevel | null {
  return projectParsed?.maxThinking ?? globalParsed.maxThinking ?? null;
}

function findAvailableRoleModelSlot(state: ProfileState, role: NativeRole): ProfileModelSlot | null {
  const ref = state.roleModels[role] ?? INHERIT;
  if (ref === INHERIT) return null;
  const exact = state.availableModels.find((model) => model.ref === ref);
  if (exact) return exact;
  const parsed = splitModelThinkingSuffix(ref);
  if (parsed.model !== ref) {
    return state.availableModels.find((model) => model.ref === parsed.model) ?? null;
  }
  return null;
}

function roleModelSlot(state: ProfileState, role: NativeRole): ProfileModelSlot | null {
  const ref = state.roleModels[role] ?? INHERIT;
  if (ref === INHERIT) return null;
  const available = findAvailableRoleModelSlot(state, role);
  if (available) return available;
  // Keep the picker usable when a saved provider is no longer authenticated.
  const baseRef = splitModelThinkingSuffix(ref).model;
  const slash = baseRef.indexOf("/");
  return {
    ref: baseRef,
    provider: slash > 0 ? baseRef.slice(0, slash) : "",
    id: slash > 0 ? baseRef.slice(slash + 1) : baseRef,
    reasoning: false,
  };
}

export function loadProfiles(ctx: ExtensionCommandContext, parentThinking?: string): ProfileState {
  const agentDir = getAgentDir();
  const settingsPath = join(agentDir, "settings.json");
  const projectSettingsPath = ctx.isProjectTrusted() ? findProjectSettingsPath(ctx.cwd) : null;

  const globalSettings = readJsonObject(settingsPath);
  const globalParsed = parseSubagentSettings(globalSettings, settingsPath);
  const { roleModels, efforts } = extractRoleOverrides(globalParsed, settingsPath);

  const projectSettings = projectSettingsPath ? readJsonObject(projectSettingsPath) : null;
  const projectParsed = projectSettings && projectSettingsPath
    ? parseSubagentSettings(projectSettings, projectSettingsPath)
    : null;

  assertNoConflicts(globalParsed, settingsPath, projectParsed, projectSettingsPath);

  const suggestionModel = resolvePromptSuggestModelRef(globalSettings);
  const availableSuggestionModels = getAllAvailableChatModels(ctx);

  return {
    efforts,
    savedEfforts: efforts,
    roleModels,
    savedRoleModels: roleModels,
    suggestionModel,
    savedSuggestionModel: suggestionModel,
    availableModels: getAvailableChatModels(availableSuggestionModels),
    availableSuggestionModels,
    parentModel: resolveParentModel(ctx),
    parentThinking: resolveDefaultThinking(globalSettings, projectSettings, parentThinking),
    settingsPath,
    projectSettingsPath,
    maxThinking: getEffectiveMaxThinking(globalParsed, projectParsed),
  };
}

export function withSuggestionModel(state: ProfileState, ref: string): ProfileState {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (!trimmed || trimmed === "off" || trimmed === "none" || trimmed === INHERIT) {
    return { ...state, suggestionModel: undefined };
  }
  const model = validateModelRef(trimmed, "suggestion model");
  if (!state.availableSuggestionModels.some((candidate) => candidate.ref === model)) {
    throw new Error(`Unavailable model: ${model}`);
  }
  return { ...state, suggestionModel: model };
}

export function withRoleModel(state: ProfileState, role: string, ref: string): ProfileState {
  assertRole(role);
  if (typeof ref === "string" && ref.trim() === INHERIT) {
    return { ...state, roleModels: { ...state.roleModels, [role]: INHERIT } };
  }
  const model = validateModelRef(ref, "role model");
  if (!state.availableModels.some((candidate) => candidate.ref === model)) {
    throw new Error(`Unavailable model: ${model}`);
  }
  return { ...state, roleModels: { ...state.roleModels, [role]: model } };
}

export function roleEfforts(state: ProfileState, role: string): RoleThinking[] {
  assertRole(role);
  const slot = roleModelSlot(state, role);
  if (!slot) {
    const allowed = EXTENDED_THINKING_LEVELS.filter(
      (level) => clampToMaxThinking(level, state.maxThinking) === level,
    );
    return [INHERIT, ...allowed];
  }
  const supported = getSupportedThinkingLevels(slot).filter(
    (level) => clampThinkingForModel(slot, level, state.maxThinking) === level,
  );
  return [INHERIT, ...supported];
}

export function withRoleEffort(state: ProfileState, role: string, thinking: string): ProfileState {
  assertRole(role);
  const level = parseRoleThinking(thinking, "effort");
  if (!roleEfforts(state, role).includes(level)) {
    throw new Error(`Unsupported effort for ${role}: ${level}`);
  }
  return { ...state, efforts: { ...state.efforts, [role]: level } };
}

export function previewProfiles(state: ProfileState): ProfileEntry[] {
  return NATIVE_ROLES.map((role) => {
    const model = state.roleModels[role] ?? INHERIT;
    const requested = state.efforts[role] ?? INHERIT;
    let thinking: RoleThinking;
    if (requested === INHERIT) {
      thinking = INHERIT;
    } else {
      const slot = findAvailableRoleModelSlot(state, role);
      thinking = slot
        ? clampThinkingForModel(slot, requested, state.maxThinking)
        : clampToMaxThinking(requested, state.maxThinking);
    }
    return { role, model, thinking };
  });
}

export async function applyProfiles(state: ProfileState): Promise<ProfileEntry[]> {
  const preview = previewProfiles(state);
  for (const entry of preview) {
    const modelChanged = state.roleModels[entry.role] !== state.savedRoleModels[entry.role];
    if (
      modelChanged &&
      entry.model !== INHERIT &&
      !state.availableModels.some((candidate) => candidate.ref === entry.model)
    ) {
      throw new Error(
        `Unavailable model for ${entry.role}: ${entry.model}. Select that role and press m to replace it.`,
      );
    }
  }

  const suggestionModelChanged = state.suggestionModel !== state.savedSuggestionModel;
  if (
    suggestionModelChanged &&
    state.suggestionModel !== undefined &&
    !state.availableSuggestionModels.some((candidate) => candidate.ref === state.suggestionModel)
  ) {
    throw new Error(
      `Unavailable model for ${SUGGESTION_MODEL_ROLE}: ${state.suggestionModel}. Select that row and press m to replace it.`,
    );
  }

  return withFileLock(state.settingsPath, () => {
    const globalSettings = readJsonObject(state.settingsPath);
    const globalParsed = parseSubagentSettings(globalSettings, state.settingsPath);
    const latest = extractRoleOverrides(globalParsed, state.settingsPath);
    const latestSuggestionModel = resolvePromptSuggestModelRef(globalSettings);

    if (JSON.stringify(latest.roleModels) !== JSON.stringify(state.savedRoleModels)) {
      throw new Error("Role models changed since profiles were loaded. Reload and try again.");
    }
    if (JSON.stringify(latest.efforts) !== JSON.stringify(state.savedEfforts)) {
      throw new Error("Profile efforts changed since profiles were loaded. Reload and try again.");
    }
    if (latestSuggestionModel !== state.savedSuggestionModel) {
      throw new Error("Suggestion model changed since profiles were loaded. Reload and try again.");
    }

    const projectParsed = state.projectSettingsPath
      ? parseSubagentSettings(readJsonObject(state.projectSettingsPath), state.projectSettingsPath)
      : null;

    assertNoConflicts(globalParsed, state.settingsPath, projectParsed, state.projectSettingsPath);

    const effectiveMaxThinking = getEffectiveMaxThinking(globalParsed, projectParsed);
    const resolvedEntries: ProfileEntry[] =
      effectiveMaxThinking === state.maxThinking
        ? preview
        : previewProfiles({ ...state, maxThinking: effectiveMaxThinking });

    const prevSubagents = isPlainObject(globalSettings.subagents) ? globalSettings.subagents : {};
    const prevOverrides = isPlainObject(prevSubagents.agentOverrides) ? prevSubagents.agentOverrides : {};
    const nextOverrides: Record<string, unknown> = { ...prevOverrides };
    let roleChanged = false;

    for (const entry of resolvedEntries) {
      const role = entry.role;
      const modelChanged = state.roleModels[role] !== state.savedRoleModels[role];
      const effortEdited = state.efforts[role] !== state.savedEfforts[role];
      const clampedAfterModelEdit =
        modelChanged &&
        state.efforts[role] !== undefined &&
        state.efforts[role] !== INHERIT &&
        entry.thinking !== state.savedEfforts[role];
      const thinkingChanged = effortEdited || clampedAfterModelEdit;

      if (!modelChanged && !thinkingChanged) continue;

      roleChanged = true;
      const existingRole = prevOverrides[role];
      const nextRole: Record<string, unknown> = isPlainObject(existingRole) ? { ...existingRole } : {};
      const existingModelSuffix =
        typeof nextRole.model === "string" ? splitModelThinkingSuffix(nextRole.model.trim()) : undefined;
      const hasExistingThinkingSuffix = existingModelSuffix?.thinking !== undefined;
      if (modelChanged) {
        nextRole.model = entry.model;
      }
      if (thinkingChanged) {
        if (!modelChanged && existingModelSuffix && hasExistingThinkingSuffix) {
          // Strip :thinking suffix so pi-subagents and hc-role-model honor the updated thinking field.
          nextRole.model = existingModelSuffix.model;
        }
        // pi-subagents rejects "inherit" in agentOverrides.<role>.thinking; false clears frontmatter/defaultThinking.
        nextRole.thinking = entry.thinking === INHERIT ? false : entry.thinking;
      } else if (modelChanged && hasExistingThinkingSuffix && nextRole.thinking !== entry.thinking) {
        // Keep the displayed effort from the removed :thinking suffix when only the model changed.
        nextRole.thinking = entry.thinking === INHERIT ? false : entry.thinking;
      }
      nextOverrides[role] = nextRole;
    }

    if (roleChanged || suggestionModelChanged) {
      const nextSettings: Record<string, unknown> = { ...globalSettings };
      if (roleChanged) {
        nextSettings.subagents = {
          ...prevSubagents,
          agentOverrides: nextOverrides,
        };
      }
      if (suggestionModelChanged) {
        const prevPromptSuggest = isPlainObject(globalSettings.promptSuggest)
          ? { ...globalSettings.promptSuggest }
          : {};
        if (state.suggestionModel) {
          prevPromptSuggest.model = state.suggestionModel;
          nextSettings.promptSuggest = prevPromptSuggest;
        } else {
          delete prevPromptSuggest.model;
          if (Object.keys(prevPromptSuggest).length > 0) {
            nextSettings.promptSuggest = prevPromptSuggest;
          } else {
            delete nextSettings.promptSuggest;
          }
        }
      }
      writeJsonAtomic(state.settingsPath, nextSettings, { mode: 0o600 });
    }

    return resolvedEntries;
  });
}
