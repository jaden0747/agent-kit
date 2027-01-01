import { existsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensureNpm, ensurePi, probeNpm, probePi } from './bootstrap.mjs';
import { npmDir, repo, settings, stateFile } from './context.mjs';
import { ensureCrg, probeCrg } from './crg.mjs';
import { ensureGraphify, probeGraphify } from './graphify.mjs';
import { run } from './exec.mjs';
import { backupPlannedChanges, format, json, removeEmptyDirs, write } from './fsutil.mjs';
import { ensureHerdrTui, prepareHerdrLocks, probeHerdr } from './herdr.mjs';
import { installLanguages } from './languages.mjs';
import { patchLspAdapter } from './patch-lsp-adapter.mjs';
import { patchOpenui } from './patch-openui.mjs';
import { installedNpmDeps, pkgName, pluginVersion } from './packages.mjs';
import { computeInstallPlan } from './plan.mjs';
import { ensureRtk, probeRtk } from './rtk.mjs';

export { computeInstallPlan };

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

function splitTextLines(buf) {
  const text = buf.toString('utf8');
  return text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
}

function diffOps(oldLines, newLines) {
  let prefix = 0;
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = Math.min(oldLines.length - prefix, newLines.length - prefix);
  while (suffix < maxSuffix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const ops = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: ' ', line: oldLines[i] });

  const m = midOld.length;
  const n = midNew.length;
  if (m * n > 2_000_000) {
    for (const line of midOld) ops.push({ type: '-', line });
    for (const line of midNew) ops.push({ type: '+', line });
  } else {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midOld[i] === midNew[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) { ops.push({ type: ' ', line: midOld[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: '-', line: midOld[i] }); i++; }
      else { ops.push({ type: '+', line: midNew[j] }); j++; }
    }
    while (i < m) { ops.push({ type: '-', line: midOld[i++] }); }
    while (j < n) { ops.push({ type: '+', line: midNew[j++] }); }
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i++) ops.push({ type: ' ', line: oldLines[i] });
  return ops;
}

export function formatUnifiedDiff(rel, oldBuf, newBuf, context = 3) {
  if (oldBuf.includes(0) || newBuf.includes(0)) return `Binary files a/${rel} and b/${rel} differ`;
  const ops = diffOps(splitTextLines(oldBuf), splitTextLines(newBuf));
  const changed = [];
  for (let idx = 0; idx < ops.length; idx++) if (ops[idx].type !== ' ') changed.push(idx);
  if (!changed.length) return `--- a/${rel}\n+++ b/${rel}\n# line endings or trailing newline differ`;

  const hunks = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (let k = 1; k < changed.length; k++) {
    const nextStart = Math.max(0, changed[k] - context);
    const nextEnd = Math.min(ops.length - 1, changed[k] + context);
    if (nextStart <= end + 1) end = nextEnd;
    else { hunks.push([start, end]); start = nextStart; end = nextEnd; }
  }
  hunks.push([start, end]);

  const out = [`--- a/${rel}`, `+++ b/${rel}`];
  for (const [hStart, hEnd] of hunks) {
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < hStart; i++) {
      if (ops[i].type !== '+') oldLine++;
      if (ops[i].type !== '-') newLine++;
    }
    let oldCount = 0;
    let newCount = 0;
    const body = [];
    for (let i = hStart; i <= hEnd; i++) {
      if (ops[i].type !== '+') oldCount++;
      if (ops[i].type !== '-') newCount++;
      body.push(`${ops[i].type}${ops[i].line}`);
    }
    const oldStart = oldCount === 0 ? 0 : oldLine;
    const newStart = newCount === 0 ? 0 : newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }
  return out.join('\n');
}

function formatBootstrapSummary(plan) {
  const npmInfo = probeNpm();
  const piInfo = probePi(plan.pi, { skipUpdate: plan.skipPiUpdate });
  const herdrInfo = probeHerdr(plan.herdr, { skipHerdr: plan.skipHerdr });
  const rtkInfo = probeRtk(plan.rtk, { skipRtk: plan.skipRtk });
  const crgInfo = probeCrg({ skip: plan.offline });
  const graphifyInfo = probeGraphify({ skip: plan.offline });

  const parts = [
    npmInfo.found ? (npmInfo.version ? `npm found (${npmInfo.version})` : 'npm found') : 'npm would be installed via nvm',
  ];
  if (!piInfo.found) {
    parts.push(`pi would be installed (kit ${plan.pi})`);
  } else if (piInfo.action === 'update') {
    parts.push(piInfo.matchesKit
      ? `pi ${piInfo.version} matches kit (would run pi update --self)`
      : `pi ${piInfo.version} (kit ${plan.pi}; would run pi update --self)`);
  } else {
    parts.push(piInfo.matchesKit ? `pi ${piInfo.version} matches kit` : `pi ${piInfo.version} (kit ${plan.pi})`);
  }

  if (herdrInfo.action === 'install') parts.push('Herdr TUI would be installed and configured');
  else if (herdrInfo.action === 'configure') parts.push('Herdr TUI would be configured');
  else if (herdrInfo.action === 'skipped') parts.push('Herdr TUI skipped');

  if (rtkInfo.action === 'install') parts.push('RTK would be installed');
  else if (rtkInfo.action === 'ready') parts.push('RTK found');
  else if (rtkInfo.action === 'skipped') parts.push('RTK skipped');

  if (crgInfo.action === 'install') parts.push('CRG would be installed');
  else if (crgInfo.action === 'ready') parts.push(`CRG found (${crgInfo.version})`);
  else if (crgInfo.action === 'no-uv') parts.push('CRG skipped (uv not found)');
  else if (crgInfo.action === 'skipped') parts.push('CRG skipped');

  if (graphifyInfo.action === 'install') parts.push('Graphify would be installed');
  else if (graphifyInfo.action === 'ready') parts.push(`Graphify found (${graphifyInfo.version})`);
  else if (graphifyInfo.action === 'no-uv') parts.push('Graphify skipped (uv not found)');
  else if (graphifyInfo.action === 'skipped') parts.push('Graphify skipped');

  return parts.join('; ');
}

export function formatDryRunReport(plan, { diff = false } = {}) {
  const lines = ['Dry run: no changes made.'];
  lines.push(`Files to write (${plan.changes.length}):`);
  for (const change of plan.changes) lines.push(`  ${change.old === undefined ? 'A' : 'M'} ${change.rel}`);

  lines.push(`Files to remove (${plan.filesToRemove.length}):`);
  for (const file of plan.filesToRemove) lines.push(`  D ${file.rel}`);

  lines.push(`Plugins to install/update (${plan.pluginsToInstall.length}):`);
  for (const plugin of plan.pluginsToInstall) {
    lines.push(`  ${plugin.source} (${plugin.installed ? `installed: ${plugin.installed}` : 'not installed'})`);
  }

  lines.push(`Plugins to remove (${plan.packagesToRemove.length}):`);
  for (const name of plan.packagesToRemove) lines.push(`  npm:${name}`);

  lines.push(`Bootstrap: ${formatBootstrapSummary(plan)}`);

  const backupCount = plan.backupEntries.length;
  lines.push(backupCount
    ? `Backups: ${backupCount} ${backupCount === 1 ? 'file' : 'files'} would be backed up to ~/.agent-kit-backups/<timestamp>/`
    : 'Backups: none');

  if (diff) {
    for (const change of plan.changes) {
      if (change.old === undefined) continue;
      lines.push('', formatUnifiedDiff(change.rel, change.old, change.data));
    }
  }
  return lines.join('\n');
}

export async function install(args = []) {
  const dryRun = args.includes('--dry-run');
  const diff = args.includes('--diff');
  if (diff && !dryRun) throw Error('--diff can only be used with --dry-run');

  const plan = computeInstallPlan(args);
  if (dryRun) {
    console.log(formatDryRunReport(plan, { diff }));
    return;
  }

  const {
    pi, herdr, rtk, config, offline, skipPiUpdate, skipHerdr, skipRtk,
    managed, localPackageNames, npmDeps, packagesToRemove,
    tabs, currentFileSet, changes, filesToRemove,
  } = plan;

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
  if (managed.has('pi-lsp-adapter')) patchLspAdapter();
  if (managed.has('pi-openui')) patchOpenui();
  if (managed.has('pi-lsp-adapter') && !offline) {
    try { await installLanguages(); }
    catch (error) { console.warn(`Language server setup skipped: ${error.message}. Use /lsp install <serverId> in Pi.`); }
  }
  ensureHerdrTui(herdr, { skipHerdr });
  ensureRtk(rtk, { skipRtk });
  ensureCrg({ skip: offline });
  ensureGraphify({ skip: offline });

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

export function update(args = []) {
  const dryRun = args.includes('--dry-run');
  if (args.includes('--diff') && !dryRun) throw Error('--diff can only be used with --dry-run');
  const willPull = !args.includes('--no-pull') && !args.includes('--offline');
  if (dryRun) {
    if (willPull) console.log(`Would run: git -C ${repo} pull --ff-only`);
  } else if (willPull) {
    run('git', ['-C', repo, 'pull', '--ff-only'], repo);
  }
  const installArgs = args.filter(a =>
    a === '--no-pi-update' || a === '--no-herdr' || a === '--no-rtk' || a === '--offline' || a === '--dry-run' || a === '--diff');
  // Spawn a fresh process so any git-pulled updates to kit.mjs take effect immediately.
  try {
    run(process.execPath, [join(repo, 'kit.mjs'), 'install', ...installArgs]);
  } catch (e) {
    process.exit(e.status ?? 1);
  }
}
