import { existsSync, readFileSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { configureAgents } from './agents.mjs';
import { activationConfigs, codexRel, disabledBuiltins, lspConfig, manifest, parentFilteredPackages, repo, roots, settings, stateFile, subagentRel } from './context.mjs';
import { assertNoSymlink, collectBackupEntries, format, json, normalize, packageSettings, stat } from './fsutil.mjs';
import { configureHerdrTabs, planSubagentMigration } from './herdr.mjs';
import { languageConfig } from './languages.mjs';
import { loadManifest } from './manifest.mjs';
import { collectRetiredPackages, installedNpmDeps, pkgName, pluginVersion } from './packages.mjs';
import { managedRootFor, resolveManagedPath, resolveRootDir } from './paths.mjs';
import { files, isOrcaSkill } from './resources.mjs';

export function planInstallChanges(imageGeneration, managed, merged, tabs, memory) {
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
    const codex = packageSettings(codexRel);
    if (codex.imageGeneration !== imageGeneration) plan(codexRel, format({ ...codex, imageGeneration }), 0o600);
  }
  // Auto-memory toggle (plan.md decision 11, review R4): kit.json is repo-root-only
  // and never synced, so the extension reads this runtime copy instead. Same
  // conditional-write pattern as imageGeneration: toggle absent → no file →
  // auto-memory.ts stays unregistered (fail-closed, like herdr/rtk opt-ins).
  if (memory !== undefined) {
    plan('.pi/agent/memory-config.json', format({ memory }), 0o600);
  }
  for (const [name, rel] of activationConfigs) {
    if (!managed.has(name)) continue;
    const options = packageSettings(rel);
    if (options.toolExposure === 'deferred') continue;
    if (!Object.hasOwn(options, 'toolActivation') || options.toolActivation === 'dynamic') {
      plan(rel, format({ ...options, toolActivation: 'eager' }), 0o600);
    }
  }
  if (managed.has('pi-subagents')) planSubagentMigration(plan);
  return { currentFileSet, changes };
}

export function planRetiredFileRemovals(prevState, removed, currentFileSet, { warn = true } = {}) {
  const filesToRemove = [];
  const retiredFiles = new Set(prevState.files ?? []);
  // A retirement in a shared manifest is not proof of local ownership.
  for (const rel of removed?.files ?? []) {
    if (warn && !retiredFiles.has(rel) && !currentFileSet.has(rel) && existsSync(resolveManagedPath(rel)))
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

export function computeInstallPlan(args = [], { warn = true } = {}) {
  const { pi, imageGeneration, herdr, rtk, memory, settings: config, removed } = loadManifest(manifest, { warn });
  const offline = process.env.PI_OFFLINE === '1' || args.includes('--offline');
  const skipPiUpdate = offline || args.includes('--no-pi-update');
  const skipHerdr = offline || args.includes('--no-herdr');
  const skipRtk = offline || args.includes('--no-rtk');

  const prevState = existsSync(stateFile) ? json(stateFile) : {};
  const local = existsSync(settings) ? json(settings) : {};
  const managed = new Set(config.packages.map(pkgName));
  const retiredPackages = collectRetiredPackages(prevState, managed);

  const localPackageNames = new Set((local.packages ?? []).map(pkg => pkgName(pkg?.source ?? pkg)).filter(Boolean));
  const npmDeps = installedNpmDeps();
  for (const spec of removed?.packages ?? []) {
    const name = pkgName(spec);
    if (warn && !managed.has(name) && !retiredPackages.has(name) && (localPackageNames.has(name) || npmDeps.has(name)))
      console.warn(`Keeping unmanaged local package: npm:${name}`);
  }
  const packagesToRemove = [...retiredPackages].filter(name => localPackageNames.has(name) || npmDeps.has(name)).sort();

  const extra = (local.packages ?? []).filter(pkg => {
    const name = pkgName(pkg?.source ?? pkg);
    return !managed.has(name) && !retiredPackages.has(name);
  });
  // Install these plugins normally, but keep them out of the main session:
  // pi-prefix-cache-compaction is registered by parent-compaction.ts;
  // pi-web-access is loaded only by web subagent roles (researcher, evidence-auditor).
  const packages = config.packages.map(source => parentFilteredPackages.includes(pkgName(source))
    ? { source, extensions: [] } : source);
  const disabledSet = new Set(disabledBuiltins);
  const baseExtensions = Array.isArray(local.extensions)
    ? local.extensions.filter(entry => typeof entry !== 'string' || !disabledSet.has(entry.trim().replace(/^[+-]/, '')))
    : [];
  const extensions = [...baseExtensions, ...disabledBuiltins.map(name => `-${name}`)];
  const merged = {
    ...local,
    ...config,
    defaultTools: local.defaultTools ?? config.defaultTools ?? ['+codemode'],
    compaction: { ...local.compaction, ...config.compaction },
    packages: [...packages, ...extra],
    extensions,
  };

  const tabs = !skipHerdr && herdr?.tui && managed.has('pi-subagents') &&
    ['darwin', 'linux'].includes(process.platform) &&
    (process.env.AGENT_KIT_HERDR_TABS ?? process.env.HERDR_ENV) === '1';
  const { currentFileSet, changes } = planInstallChanges(imageGeneration, managed, merged, tabs, memory);
  const filesToRemove = planRetiredFileRemovals(prevState, removed, currentFileSet, { warn });

  const pluginsToInstall = [];
  for (const source of config.packages) {
    const name = pkgName(source);
    let installed = null;
    try { installed = pluginVersion(name); } catch { installed = null; }
    if (!installed || !source.endsWith('@' + installed)) {
      pluginsToInstall.push({ source, name, installed });
    }
  }
  const backupEntries = collectBackupEntries(changes, filesToRemove, packagesToRemove);

  return {
    pi, imageGeneration, herdr, rtk, config, removed,
    offline, skipPiUpdate, skipHerdr, skipRtk,
    prevState, local, managed, retiredPackages, localPackageNames, npmDeps,
    packagesToRemove, merged, tabs, currentFileSet, changes, filesToRemove,
    pluginsToInstall, backupEntries,
  };
}
