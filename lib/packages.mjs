import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { npmDir, npmPackageJson, parentPackageFilters } from './context.mjs';
import { json } from './fsutil.mjs';

export const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

export const pkgName = spec => typeof spec === 'string' && /^npm:((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@[^/]+)?$/.exec(spec)?.[1];
export const pluginVersion = name => json(join(npmDir, 'node_modules', name, 'package.json')).version;

export function packageFilterMatches(entry, name, filters = parentPackageFilters) {
  const expectedFilter = Object.hasOwn(filters, name) ? filters[name] : null;
  if (!expectedFilter) return typeof entry === 'string';
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { source: _source, ...filter } = entry;
  return isDeepStrictEqual(filter, expectedFilter);
}

// Packages pi-subagents cannot load from placed tabs: autoload:false or a restricted extensions list.
export const filteredPackageNames = packages => new Set(
  (packages ?? [])
    .filter(entry => entry && typeof entry === 'object' && typeof entry.source === 'string' &&
      (entry.autoload === false || Object.hasOwn(entry, 'extensions')))
    .map(entry => `npm:${pkgName(entry.source)}`)
);

export const version = value => {
  if (!EXACT_VERSION_RE.test(value)) throw Error(`Expected an exact version: ${value}`);
  return value;
};

export const installedNpmDeps = () => new Set(existsSync(npmPackageJson) ? Object.keys(json(npmPackageJson).dependencies ?? {}) : []);

export function collectRetiredPackages(prevState, managed) {
  const retiredPackages = new Set();
  for (const spec of prevState.packages ?? []) {
    const name = pkgName(spec);
    if (!name) throw Error(`Invalid retired package spec: ${spec}`);
    if (!managed.has(name)) retiredPackages.add(name);
  }
  return retiredPackages;
}
