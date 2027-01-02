import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertNoSymlink, json } from './fsutil.mjs';
import { checkLspAdapterPatch, patchLspAdapter } from './patch-lsp-adapter.mjs';
import { checkOpenuiPatch, patchOpenui } from './patch-openui.mjs';

export const PI_CLI_PACKAGE = '@earendil-works/pi-coding-agent';
export const PI_CORE_PACKAGES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
];

export const RISK_ORDER = {
  standard: 0,
  light: 1,
  coupled: 2,
  patched: 3,
};

export const PLUGIN_CONTRACTS = {
  'pi-lsp-adapter': {
    risk: 'patched',
    requiredFiles: ['src/index.ts', 'src'],
    patch: {
      moduleRel: 'lib/patch-lsp-adapter.mjs',
      check: checkLspAdapterPatch,
      apply: patchLspAdapter,
    },
    notes: 'Patched by lib/patch-lsp-adapter.mjs; loaded via src/index.ts',
  },
  'pi-openui': {
    risk: 'patched',
    requiredFiles: ['src/pi/extension.ts'],
    patch: {
      moduleRel: 'lib/patch-openui.mjs',
      check: checkOpenuiPatch,
      apply: patchOpenui,
    },
    notes: 'Patched by lib/patch-openui.mjs (src/pi/extension.ts)',
  },
  'pi-subagents': {
    risk: 'coupled',
    minVersion: '0.91.0',
    requiredFiles: [],
    notes: 'Herdr tab placement requires >=0.91.0; subagent profile/routing hooks',
  },
  'pi-openai-codex-compat': {
    risk: 'coupled',
    requiredFiles: ['extensions/index.ts'],
    notes: 'Worker apply_patch loads extensions/index.ts; imageGeneration config',
  },
  'pi-web-access': {
    risk: 'coupled',
    requiredFiles: ['dist/index.js'],
    notes: 'Parent-filtered; web roles load dist/index.js',
  },
  'pi-prefix-cache-compaction': {
    risk: 'coupled',
    requiredFiles: ['src/index.ts'],
    notes: 'Parent-filtered; loaded by resources/extensions/parent-compaction.ts',
  },
  'pi-cachepoint': {
    risk: 'light',
    requiredFiles: [],
    notes: 'vscode-powerline.ts inspects pi-cachepoint event details',
  },
  'pi-vimify': {
    risk: 'light',
    requiredFiles: [],
    notes: 'prompt-suggest/editor.ts integrates with pi-vimify editor',
  },
};

export function getPluginContract(name) {
  const entry = PLUGIN_CONTRACTS[name];
  return {
    name,
    risk: entry?.risk ?? 'standard',
    minVersion: entry?.minVersion ?? null,
    requiredFiles: entry?.requiredFiles ?? [],
    patch: entry?.patch ?? null,
    notes: entry?.notes ?? '',
  };
}

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?$/.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw Error(`Invalid semver comparison: ${a} vs ${b}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  const preA = pa.prerelease;
  const preB = pb.prerelease;
  if (!preA.length && !preB.length) return 0;
  if (!preA.length) return 1;
  if (!preB.length) return -1;
  const len = Math.max(preA.length, preB.length);
  for (let i = 0; i < len; i++) {
    if (i >= preA.length) return -1;
    if (i >= preB.length) return 1;
    const idA = preA[i];
    const idB = preB[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) > Number(idB) ? 1 : -1;
    if (numA !== numB) return numA ? -1 : 1;
    return idA > idB ? 1 : -1;
  }
  return 0;
}

export function classifySemverBump(from, to) {
  const pf = parseSemver(from);
  const pt = parseSemver(to);
  if (!pf || !pt) return 'unknown';
  const cmp = compareSemver(to, from);
  if (cmp === 0) return 'none';
  if (cmp < 0) return 'downgrade';
  if (pt.prerelease.length) return 'prerelease';
  if (pt.major > pf.major) return 'major';
  if (pt.minor > pf.minor) return 'minor';
  return 'patch';
}

export function checkPiCoreSync(kitObj, pkgJsonObj) {
  const kitPi = typeof kitObj?.pi === 'string' ? kitObj.pi : null;
  const devDeps = pkgJsonObj?.devDependencies ?? {};
  const mismatches = [];
  if (kitPi) {
    for (const pkg of PI_CORE_PACKAGES) {
      const actual = devDeps[pkg] ?? null;
      if (actual !== kitPi) mismatches.push({ name: pkg, expected: kitPi, actual });
    }
  }
  return { ok: Boolean(kitPi) && mismatches.length === 0, kitPi, mismatches };
}

export function verifyPluginDirectory(name, rootDir, { expectedVersion = null, allowAnyPatchVersion = true } = {}) {
  const contract = getPluginContract(name);
  const errors = [];
  const warnings = [];
  let version = null;
  let patchResult = null;

  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) {
    errors.push(`Missing package.json in ${name}`);
    return { ok: false, name, version, risk: contract.risk, errors, warnings, patchResult, contract };
  }

  try {
    assertNoSymlink(pkgPath, rootDir);
    const pkg = json(pkgPath);
    version = typeof pkg?.version === 'string' ? pkg.version : null;
  } catch (error) {
    errors.push(`Failed to read package.json for ${name}: ${error.message}`);
    return { ok: false, name, version, risk: contract.risk, errors, warnings, patchResult, contract };
  }

  if (!version) {
    errors.push(`Missing version in ${name}/package.json`);
  } else {
    if (expectedVersion && version !== expectedVersion) {
      errors.push(`Expected ${name}@${expectedVersion}, found ${version}`);
    }
    if (contract.minVersion) {
      try {
        if (compareSemver(version, contract.minVersion) < 0) {
          errors.push(`${name}@${version} is below minimum required version ${contract.minVersion}`);
        }
      } catch (error) {
        errors.push(`Invalid version for ${name}: ${error.message}`);
      }
    }
  }

  for (const rel of contract.requiredFiles) {
    const filePath = join(rootDir, rel);
    if (!existsSync(filePath)) {
      errors.push(`Missing required internal path ${name}/${rel}`);
      continue;
    }
    try {
      assertNoSymlink(filePath, rootDir);
    } catch (error) {
      errors.push(error.message);
    }
  }

  if (contract.patch) {
    try {
      patchResult = contract.patch.check(rootDir, { allowAnyVersion: allowAnyPatchVersion });
      if (!patchResult.ok) {
        errors.push(`Patch check failed (${patchResult.status}): ${patchResult.error}`);
      } else if (!patchResult.versionSupported) {
        warnings.push(
          `Patch substrings matched cleanly on ${name}@${version}; ${contract.patch.moduleRel} SUPPORTED_VERSION will be updated from ${patchResult.supportedVersion} to ${version}`,
        );
      }
    } catch (error) {
      errors.push(`Patch check error for ${name}: ${error.message}`);
    }
  }

  return {
    ok: errors.length === 0,
    name,
    version,
    risk: contract.risk,
    errors,
    warnings,
    patchResult,
    contract,
  };
}
