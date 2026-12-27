import { existsSync, readFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { configureAgents } from './agents.mjs';
import { activationConfigs, codexRel, lspConfig, repo, roots, subagentRel } from './context.mjs';
import { assertNoSymlink, format, json, normalize, packageSettings, stat } from './fsutil.mjs';
import { configureHerdrTabs, planSubagentMigration } from './herdr.mjs';
import { languageConfig } from './languages.mjs';
import { managedRootFor, resolveManagedPath, resolveRootDir } from './paths.mjs';
import { files, isOrcaSkill } from './resources.mjs';

export function planInstallChanges(imageGeneration, managed, merged, tabs) {
  const currentFileSet = new Set();
  const changes = [];
  function plan(rel, content, mode) {
    const path = resolveManagedPath(rel);
    assertNoSymlink(path);
    const old = existsSync(path) ? readFileSync(path) : undefined;
    if (!old?.equals(content)) changes.push({ rel, path, data: content, old, mode });
  }
  for (const [key, root] of Object.entries(roots)) {
    const dir = join(repo, 'resources', key);
    for (const file of files(dir, root)) {
      const path = join(dir, file);
      const rel = normalize(join(root, file));
      currentFileSet.add(rel);
      plan(rel, readFileSync(path), stat(path).mode & 0o777);
    }
  }
  configureAgents(merged, managed);
  if (tabs) configureHerdrTabs(merged);
  plan('.pi/agent/settings.json', format(merged), 0o600);
  if (managed.has('pi-lsp-adapter')) {
    assertNoSymlink(lspConfig);
    const config = existsSync(lspConfig) ? json(lspConfig) : { warmup: false, installMode: 'off' };
    const clang = (process.env.PATH ?? '').split(delimiter).some(dir =>
      isAbsolute(dir) && existsSync(join(dir, process.platform === 'win32' ? 'clangd.exe' : 'clangd')));
    plan('.pi/agent/lsp.json', format(languageConfig(config, clang)), 0o600);
  }
  if (imageGeneration !== undefined) {
    if (typeof imageGeneration !== 'boolean') throw Error('Expected boolean imageGeneration in kit.json');
    const codex = packageSettings(codexRel);
    if (codex.imageGeneration !== imageGeneration) plan(codexRel, format({ ...codex, imageGeneration }), 0o600);
  }
  for (const [name, rel] of activationConfigs) {
    if (!managed.has(name)) continue;
    const options = packageSettings(rel);
    if (!Object.hasOwn(options, 'toolActivation')) {
      plan(rel, format({ ...options, toolActivation: 'dynamic' }), 0o600);
    }
  }
  if (managed.has('pi-subagents')) planSubagentMigration(plan);
  return { currentFileSet, changes };
}

export function planRetiredFileRemovals(prevState, removed, currentFileSet) {
  const filesToRemove = [];
  const retiredFiles = new Set(prevState.files ?? []);
  // A retirement in a shared manifest is not proof of local ownership.
  for (const rel of removed?.files ?? []) {
    if (!managedRootFor(rel)) throw Error(`Refusing to remove unmanaged path: ${rel}`);
    if (!retiredFiles.has(rel) && !currentFileSet.has(rel) && existsSync(resolveManagedPath(rel)))
      console.warn(`Keeping unmanaged local file: ${rel}`);
  }
  for (const rel of [...retiredFiles].sort()) {
    if (currentFileSet.has(rel) || normalize(rel) === subagentRel) continue;
    const root = managedRootFor(rel);
    if (!root) throw Error(`Refusing to remove unmanaged path: ${rel}`);
    // Older installs tracked Orca skills; relinquish ownership without deleting them.
    if (isOrcaSkill(root, normalize(rel).slice(root.length + 1).split('/')[0])) continue;
    const path = resolveManagedPath(rel);
    assertNoSymlink(path);
    if (stat(path)?.isFile()) {
      filesToRemove.push({ rel, path, old: readFileSync(path), rootDir: resolveRootDir(root) });
    }
  }
  return filesToRemove;
}
