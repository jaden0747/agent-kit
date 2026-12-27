import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { npmDir, npmPackageJson } from './context.mjs';
import { json } from './fsutil.mjs';

export const pkgName = spec => typeof spec === 'string' && /^npm:((?:@[\w.-]+\/)?[\w-][\w.-]*)(?:@[^/]+)?$/.exec(spec)?.[1];
export const pluginVersion = name => json(join(npmDir, 'node_modules', name, 'package.json')).version;

export const version = value => {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(value)) throw Error(`Expected an exact version: ${value}`);
  return value;
};

export const installedNpmDeps = () => new Set(existsSync(npmPackageJson) ? Object.keys(json(npmPackageJson).dependencies ?? {}) : []);

export function validatePinnedPackages(packages) {
  for (const source of packages) {
    const name = pkgName(source);
    if (!name || !source.includes('@')) throw Error(`Invalid pinned package in kit.json: ${source}`);
    version(source.slice(source.lastIndexOf('@') + 1));
  }
}

export function collectRetiredPackages(prevState, managed) {
  const retiredPackages = new Set();
  for (const spec of prevState.packages ?? []) {
    const name = pkgName(spec);
    if (!name) throw Error(`Invalid retired package spec: ${spec}`);
    if (!managed.has(name)) retiredPackages.add(name);
  }
  return retiredPackages;
}
