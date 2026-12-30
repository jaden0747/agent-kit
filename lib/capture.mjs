import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexRel, manifest, parentPackageFilters, preferences, repo, roots, settings, stateFile } from './context.mjs';
import { piVersion } from './exec.mjs';
import { format, json, normalize, packageSettings, removeEmptyDirs, stat, write } from './fsutil.mjs';
import { loadManifest } from './manifest.mjs';
import { pkgName, pluginVersion, version } from './packages.mjs';
import { managedRootFor, resolveRootDir } from './paths.mjs';
import { files } from './resources.mjs';

export function capture() {
  const prevManifest = existsSync(manifest) ? loadManifest(manifest) : {};
  const installed = existsSync(stateFile) ? json(stateFile) : {};
  const ownedFiles = new Set(installed.files ?? []);
  const ownedPackages = new Set((installed.packages ?? []).map(pkgName).filter(Boolean));
  const { imageGeneration = prevManifest.imageGeneration } = packageSettings(codexRel);
  if (imageGeneration !== undefined && typeof imageGeneration !== 'boolean') throw Error('Expected boolean imageGeneration');
  const prevPackages = new Set((prevManifest.settings?.packages ?? []).map(pkgName).filter(Boolean));
  const prevRemovedPackages = new Set((prevManifest.removed?.packages ?? []).map(pkgName).filter(Boolean));
  const prevRemovedFiles = new Set((prevManifest.removed?.files ?? []).filter(rel => managedRootFor(rel)));

  const prevFiles = new Map();
  for (const [key, root] of Object.entries(roots)) {
    const dir = join(repo, 'resources', key);
    for (const file of files(dir, root)) {
      prevFiles.set(normalize(join(root, file)), join(dir, file));
    }
  }

  const local = json(settings);
  const config = Object.fromEntries(preferences.filter(k => k in local).map(k => [k, local[k]]));
  config.packages = (local.packages ?? []).map(source => {
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const name = pkgName(source.source);
      if (Object.hasOwn(parentPackageFilters, name)) {
        const { source: inner, ...filter } = source;
        if (isDeepStrictEqual(filter, parentPackageFilters[name])) source = inner;
      }
    }
    const name = pkgName(source);
    if (!name) throw Error('Review non-npm or filtered packages manually before capture.');
    return `npm:${name}@${version(pluginVersion(name))}`;
  });
  // A pull can bring in resources and pins this machine has never installed.
  const localNames = new Set(config.packages.map(pkgName));
  for (const source of prevManifest.settings?.packages ?? []) {
    const name = pkgName(source);
    if (name && !localNames.has(name) && !ownedPackages.has(name)) {
      console.warn(`Keeping untracked package absent locally: ${source}`);
      config.packages.push(source);
    }
  }

  const currentFiles = new Set();
  let filesAdded = 0;
  let filesUpdated = 0;
  for (const [key, root] of Object.entries(roots)) {
    const src = resolveRootDir(root);
    for (const file of files(src, root)) {
      const path = join(src, file);
      const content = readFileSync(path);
      if (/(?:^|\/)(?:auth|credentials|secrets|settings)\.json$/i.test(normalize(file)) || /BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[\w]{30,}|sk-[\w-]{24,}/.test(content.toString())) {
        throw Error(`Review sensitive file: ${path}`);
      }
      const rel = normalize(join(root, file));
      currentFiles.add(rel);
      const dest = join(repo, 'resources', key, file);
      const mode = stat(path).mode & 0o777;
      const old = existsSync(dest) ? readFileSync(dest) : undefined;
      if (!old) filesAdded++;
      else if (!old.equals(content) || (stat(dest).mode & 0o777) !== mode) filesUpdated++;
      if (!old || !old.equals(content) || (stat(dest).mode & 0o777) !== mode) write(dest, content, mode);
    }
  }

  const prunedFiles = [];
  for (const [rel, repoPath] of prevFiles) {
    if (currentFiles.has(rel)) continue;
    if (!ownedFiles.has(rel)) {
      console.warn(`Keeping untracked resource absent locally: ${rel}`);
      currentFiles.add(rel);
      continue;
    }
    unlinkSync(repoPath);
    removeEmptyDirs(dirname(repoPath), join(repo, 'resources'));
    prunedFiles.push(rel);
  }

  const removedFiles = [...new Set([...prevRemovedFiles, ...prunedFiles])].filter(rel => !currentFiles.has(rel)).sort();
  const currentPackageNames = new Set(config.packages.map(pkgName));
  const newlyRemovedPackages = [...prevPackages].filter(name => !currentPackageNames.has(name));
  const newlyAddedPackages = [...currentPackageNames].filter(name => !prevPackages.has(name));
  const removedPackages = [...new Set([...prevRemovedPackages, ...newlyRemovedPackages])]
    .filter(name => !currentPackageNames.has(name))
    .sort()
    .map(name => `npm:${name}`);

  const removed = {};
  if (removedFiles.length) removed.files = removedFiles;
  if (removedPackages.length) removed.packages = removedPackages;
  const snapshot = {
    ...(prevManifest.$schema !== undefined ? { $schema: prevManifest.$schema } : {}),
    pi: version(piVersion()),
    ...(imageGeneration !== undefined ? { imageGeneration } : {}),
    ...(prevManifest.herdr !== undefined ? { herdr: prevManifest.herdr } : {}),
    ...(prevManifest.rtk !== undefined ? { rtk: prevManifest.rtk } : {}),
    settings: config,
    ...(Object.keys(removed).length ? { removed } : {}),
  };
  write(manifest, format(snapshot), 0o600);

  console.log(
    `Snapshot ready: ${filesAdded} files added, ${filesUpdated} updated, ${prunedFiles.length} pruned; ` +
    `${newlyAddedPackages.length} plugins added, ${newlyRemovedPackages.length} removed (${config.packages.length} total).`
  );
  if (newlyAddedPackages.length) console.log(`  + plugins: ${newlyAddedPackages.join(', ')}`);
  if (newlyRemovedPackages.length) console.log(`  - plugins: ${newlyRemovedPackages.join(', ')}`);
  if (prunedFiles.length) console.log(`  - files: ${prunedFiles.join(', ')}`);
  console.log('Review git status and diffs before pushing.');
}
