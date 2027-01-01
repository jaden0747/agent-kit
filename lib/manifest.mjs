import { manifest as defaultManifest, preferences } from './context.mjs';
import { json } from './fsutil.mjs';
import { EXACT_VERSION_RE, pkgName } from './packages.mjs';
import { managedRootFor } from './paths.mjs';

export const TOP_LEVEL_KEYS = ['$schema', 'pi', 'imageGeneration', 'herdr', 'rtk', 'memory', 'settings', 'removed'];
export const HERDR_KEYS = ['tui', 'integrations'];
export const HERDR_INTEGRATIONS = ['pi'];
export const RTK_KEYS = ['enabled'];
export const REMOVED_KEYS = ['packages', 'files'];

const TOP_LEVEL_SET = new Set(TOP_LEVEL_KEYS);
const HERDR_KEY_SET = new Set(HERDR_KEYS);
const HERDR_INTEGRATION_SET = new Set(HERDR_INTEGRATIONS);
const RTK_KEY_SET = new Set(RTK_KEYS);
const REMOVED_KEY_SET = new Set(REMOVED_KEYS);
const SETTINGS_KEY_SET = new Set([...preferences, 'packages']);
const SETTINGS_TYPES = {
  theme: 'string',
  defaultProvider: 'string',
  defaultModel: 'string',
  defaultThinkingLevel: 'string',
  tuiMode: 'string',
  quietStartup: 'boolean',
  compaction: 'object',
  hideThinkingBlock: 'boolean',
  showHardwareCursor: 'boolean',
};
const PI_SEMVER_RE = /^\d+\.\d+\.\d+$/;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function formatGot(value) {
  if (value === undefined) return 'undefined';
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function validateManifest(obj) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(obj)) {
    errors.push(`kit.json: expected a JSON object, got ${formatGot(obj)}`);
    return { errors, warnings };
  }

  for (const key of Object.keys(obj)) {
    if (!TOP_LEVEL_SET.has(key)) {
      errors.push(`kit.json: unknown top-level key ${formatGot(key)}`);
    }
  }

  if (obj.$schema !== undefined && (typeof obj.$schema !== 'string' || !obj.$schema.trim())) {
    errors.push(`kit.json: $schema: expected non-empty string, got ${formatGot(obj.$schema)}`);
  }

  if (typeof obj.pi !== 'string' || !PI_SEMVER_RE.test(obj.pi)) {
    errors.push(`kit.json: pi: expected exact semver "<x.y.z>", got ${formatGot(obj.pi)}`);
  }

  if (obj.imageGeneration !== undefined && typeof obj.imageGeneration !== 'boolean') {
    errors.push(`kit.json: imageGeneration: expected boolean, got ${formatGot(obj.imageGeneration)}`);
  }

  if (obj.herdr !== undefined) {
    if (!isPlainObject(obj.herdr)) {
      errors.push(`kit.json: herdr: expected an object, got ${formatGot(obj.herdr)}`);
    } else {
      for (const key of Object.keys(obj.herdr)) {
        if (!HERDR_KEY_SET.has(key)) {
          errors.push(`kit.json: herdr.${key}: unknown key`);
        }
      }
      if (typeof obj.herdr.tui !== 'boolean') {
        errors.push(`kit.json: herdr.tui: expected boolean, got ${formatGot(obj.herdr.tui)}`);
      }
      if (!Array.isArray(obj.herdr.integrations)) {
        errors.push(`kit.json: herdr.integrations: expected an array, got ${formatGot(obj.herdr.integrations)}`);
      } else {
        const seenIntegrations = new Set();
        for (let i = 0; i < obj.herdr.integrations.length; i++) {
          const item = obj.herdr.integrations[i];
          if (typeof item !== 'string' || !HERDR_INTEGRATION_SET.has(item)) {
            errors.push(`kit.json: herdr.integrations[${i}]: expected one of ${HERDR_INTEGRATIONS.join(', ')}, got ${formatGot(item)}`);
          } else if (seenIntegrations.has(item)) {
            errors.push(`kit.json: herdr.integrations[${i}]: duplicate integration ${formatGot(item)}`);
          } else {
            seenIntegrations.add(item);
          }
        }
      }
    }
  }

  if (obj.rtk !== undefined) {
    if (!isPlainObject(obj.rtk)) {
      errors.push(`kit.json: rtk: expected an object, got ${formatGot(obj.rtk)}`);
    } else {
      for (const key of Object.keys(obj.rtk)) {
        if (!RTK_KEY_SET.has(key)) {
          errors.push(`kit.json: rtk.${key}: unknown key`);
        }
      }
      if (typeof obj.rtk.enabled !== 'boolean') {
        errors.push(`kit.json: rtk.enabled: expected boolean, got ${formatGot(obj.rtk.enabled)}`);
      }
    }
  }

  if (obj.memory !== undefined && typeof obj.memory !== 'boolean') {
    errors.push(`kit.json: memory: expected boolean, got ${formatGot(obj.memory)}`);
  }

  const seenPackages = new Map();
  if (!isPlainObject(obj.settings)) {
    errors.push(`kit.json: settings: expected an object, got ${formatGot(obj.settings)}`);
  } else {
    for (const key of Object.keys(obj.settings)) {
      if (!SETTINGS_KEY_SET.has(key)) {
        warnings.push(`kit.json: settings.${key}: unknown setting key`);
      } else if (key !== 'packages' && obj.settings[key] !== undefined) {
        const expected = SETTINGS_TYPES[key];
        const val = obj.settings[key];
        const ok = expected === 'object' ? isPlainObject(val) : typeof val === expected;
        if (!ok) {
          errors.push(`kit.json: settings.${key}: expected ${expected === 'object' ? 'an object' : expected}, got ${formatGot(val)}`);
        }
      }
    }
    if (!Array.isArray(obj.settings.packages)) {
      errors.push(`kit.json: settings.packages: expected an array, got ${formatGot(obj.settings.packages)}`);
    } else {
      for (let i = 0; i < obj.settings.packages.length; i++) {
        const spec = obj.settings.packages[i];
        const name = pkgName(spec);
        const prefix = name ? `npm:${name}@` : '';
        const ver = name && typeof spec === 'string' && spec.startsWith(prefix) ? spec.slice(prefix.length) : '';
        if (!name || !EXACT_VERSION_RE.test(ver)) {
          errors.push(`kit.json: settings.packages[${i}]: expected "npm:<name>@<x.y.z>", got ${formatGot(spec)}`);
        } else if (seenPackages.has(name)) {
          errors.push(`kit.json: settings.packages[${i}]: duplicate package ${formatGot(name)} (already at settings.packages[${seenPackages.get(name)}])`);
        } else {
          seenPackages.set(name, i);
        }
      }
    }
  }

  if (obj.removed !== undefined) {
    if (!isPlainObject(obj.removed)) {
      errors.push(`kit.json: removed: expected an object, got ${formatGot(obj.removed)}`);
    } else {
      for (const key of Object.keys(obj.removed)) {
        if (!REMOVED_KEY_SET.has(key)) {
          errors.push(`kit.json: removed.${key}: unknown key`);
        }
      }
      if (obj.removed.packages !== undefined) {
        if (!Array.isArray(obj.removed.packages)) {
          errors.push(`kit.json: removed.packages: expected an array, got ${formatGot(obj.removed.packages)}`);
        } else {
          const seenRemovedPackages = new Map();
          for (let i = 0; i < obj.removed.packages.length; i++) {
            const spec = obj.removed.packages[i];
            const name = pkgName(spec);
            if (!name) {
              errors.push(`kit.json: removed.packages[${i}]: expected "npm:<name>", got ${formatGot(spec)}`);
            } else if (seenPackages.has(name)) {
              errors.push(`kit.json: removed.packages[${i}]: package ${formatGot(name)} overlaps with settings.packages`);
            } else if (seenRemovedPackages.has(name)) {
              errors.push(`kit.json: removed.packages[${i}]: duplicate package ${formatGot(name)} (already at removed.packages[${seenRemovedPackages.get(name)}])`);
            } else {
              seenRemovedPackages.set(name, i);
            }
          }
        }
      }
      if (obj.removed.files !== undefined) {
        if (!Array.isArray(obj.removed.files)) {
          errors.push(`kit.json: removed.files: expected an array, got ${formatGot(obj.removed.files)}`);
        } else {
          const seenRemovedFiles = new Map();
          for (let i = 0; i < obj.removed.files.length; i++) {
            const rel = obj.removed.files[i];
            if (typeof rel !== 'string' || !managedRootFor(rel)) {
              errors.push(`kit.json: removed.files[${i}]: unmanaged path ${formatGot(rel)}`);
            } else {
              const norm = rel.replaceAll('\\', '/');
              if (seenRemovedFiles.has(norm)) {
                errors.push(`kit.json: removed.files[${i}]: duplicate path ${formatGot(rel)} (already at removed.files[${seenRemovedFiles.get(norm)}])`);
              } else {
                seenRemovedFiles.set(norm, i);
              }
            }
          }
        }
      }
    }
  }

  return { errors, warnings };
}

export function loadManifest(path = defaultManifest, { warn = true } = {}) {
  let obj;
  try {
    obj = json(path);
  } catch (error) {
    throw Error(`kit.json: failed to read or parse JSON (${error.message})`);
  }
  const { errors, warnings } = validateManifest(obj);
  if (warn) {
    for (const warning of warnings) console.warn(`Warning: ${warning}`);
  }
  if (errors.length) {
    throw Error(errors.join('\n'));
  }
  return obj;
}
