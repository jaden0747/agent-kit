import { existsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureNpm, ensurePi } from './bootstrap.mjs';
import { manifest, npmDir, repo, settings, stateFile } from './context.mjs';
import { run } from './exec.mjs';
import { backupPlannedChanges, format, json, removeEmptyDirs, write } from './fsutil.mjs';
import { ensureHerdrTui, prepareHerdrLocks } from './herdr.mjs';
import { installLanguages } from './languages.mjs';
import { collectRetiredPackages, installedNpmDeps, pkgName, pluginVersion, validatePinnedPackages } from './packages.mjs';
import { planInstallChanges, planRetiredFileRemovals } from './plan.mjs';

export function verifyInstalledState(config, packagesToRemove) {
  for (const source of config.packages) {
    if (!source.endsWith('@' + pluginVersion(pkgName(source)))) throw Error(`Check package: ${source}`);
  }
  const finalSettingsPackages = new Set(
    ((existsSync(settings) ? json(settings).packages : []) ?? []).map(pkg => pkgName(pkg?.source ?? pkg)).filter(Boolean),
  );
  const finalNpmDeps = installedNpmDeps();
  for (const name of packagesToRemove) {
    if (finalSettingsPackages.has(name) || finalNpmDeps.has(name)) throw Error(`Failed to remove package: npm:${name}`);
  }
}

export async function install(args = []) {
  const skipPiUpdate = process.env.PI_OFFLINE === '1' || args.includes('--offline') || args.includes('--no-pi-update');
  const skipHerdr = process.env.PI_OFFLINE === '1' || args.includes('--offline') || args.includes('--no-herdr');
  const { pi, imageGeneration, herdr, settings: config, removed } = json(manifest);
  validatePinnedPackages(config.packages);

  const prevState = existsSync(stateFile) ? json(stateFile) : {};
  const local = existsSync(settings) ? json(settings) : {};
  const managed = new Set(config.packages.map(pkgName));
  const retiredPackages = collectRetiredPackages(prevState, managed);

  const localPackageNames = new Set((local.packages ?? []).map(pkg => pkgName(pkg?.source ?? pkg)).filter(Boolean));
  const npmDeps = installedNpmDeps();
  for (const spec of removed?.packages ?? []) {
    const name = pkgName(spec);
    if (!name) throw Error(`Invalid retired package spec: ${spec}`);
    if (!managed.has(name) && !retiredPackages.has(name) && (localPackageNames.has(name) || npmDeps.has(name)))
      console.warn(`Keeping unmanaged local package: npm:${name}`);
  }
  const packagesToRemove = [...retiredPackages].filter(name => localPackageNames.has(name) || npmDeps.has(name)).sort();

  const extra = (local.packages ?? []).filter(pkg => {
    const name = pkgName(pkg?.source ?? pkg);
    return !managed.has(name) && !retiredPackages.has(name);
  });
  const merged = { ...local, ...config, compaction: { ...local.compaction, ...config.compaction }, packages: [...config.packages, ...extra] };

  const tabs = !skipHerdr && herdr?.tui && managed.has('pi-subagents') &&
    ['darwin', 'linux'].includes(process.platform) &&
    (process.env.AGENT_KIT_HERDR_TABS ?? process.env.HERDR_ENV) === '1';
  const { currentFileSet, changes } = planInstallChanges(imageGeneration, managed, merged, tabs);
  const filesToRemove = planRetiredFileRemovals(prevState, removed, currentFileSet);

  const installedNpm = ensureNpm();
  ensurePi(pi, { skipUpdate: skipPiUpdate });
  backupPlannedChanges(changes, filesToRemove, packagesToRemove);
  if (tabs) prepareHerdrLocks();

  for (const name of packagesToRemove) {
    if (localPackageNames.has(name)) run('pi', ['remove', `npm:${name}`, '--no-approve']);
    else if (npmDeps.has(name)) run('npm', ['uninstall', name, '--prefix', '.'], npmDir);
  }

  for (const change of changes) write(change.path, change.data, change.mode);
  for (const file of filesToRemove) {
    unlinkSync(file.path);
    removeEmptyDirs(dirname(file.path), file.rootDir);
  }

  const missing = config.packages.filter(source => {
    try { return !source.endsWith('@' + pluginVersion(pkgName(source))); } catch { return true; }
  });
  // Pi skips pinned sources during update, even when not yet installed.
  for (const source of missing) run('pi', ['install', source, '--no-approve']);
  verifyInstalledState(config, packagesToRemove);
  if (managed.has('pi-lsp-adapter') && !args.includes('--offline') && process.env.PI_OFFLINE !== '1') {
    try { await installLanguages(); }
    catch (error) { console.warn(`Language server setup skipped: ${error.message}. Use /lsp install <serverId> in Pi.`); }
  }
  ensureHerdrTui(herdr, { skipHerdr });

  write(stateFile, format({
    files: [...currentFileSet].sort(),
    packages: [...managed].sort().map(name => `npm:${name}`),
  }), 0o600);

  console.log(
    `Ready: ${changes.length} files changed, ${filesToRemove.length} files removed; ` +
    `${missing.length} plugins installed/updated, ${packagesToRemove.length} removed, ${config.packages.length} verified. ` +
    'Start pi and use /login if needed.'
  );
  if (installedNpm) {
    console.log(
      process.platform === 'win32'
        ? 'Note: Open a new PowerShell window to use nvm, node, and npm in future sessions.'
        : 'Note: Open a new terminal (or source your shell profile) to use nvm, node, and npm in future shells.'
    );
  }
}

export function update(args) {
  if (!args.includes('--no-pull') && !args.includes('--offline')) {
    run('git', ['-C', repo, 'pull', '--ff-only'], repo);
  }
  const installArgs = args.filter(a => a === '--no-pi-update' || a === '--no-herdr' || a === '--offline');
  // Spawn a fresh process so any git-pulled updates to kit.mjs take effect immediately.
  try {
    run(process.execPath, [join(repo, 'kit.mjs'), 'install', ...installArgs]);
  } catch (e) {
    process.exit(e.status ?? 1);
  }
}
